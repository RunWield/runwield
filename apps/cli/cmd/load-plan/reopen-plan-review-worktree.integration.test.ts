import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import type { SequenceReviewPresentation } from "@runwield/plans/lifecycle";
import { recordPlanEvent, seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { submitPlanForReview } from "@runwield/browser-review/plan-review";
import {
    createScriptedReviewBrowser,
    readReviewPagePayload,
} from "../../../../test-support/browser-review/scripted-review-browser.ts";
import { fileURLToPath } from "node:url";
import { collectProcessOutput } from "../../../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession, SessionHost } from "@runwield/session-runtime/host";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { join } from "node:path";
import { defineGitFixture, git } from "../../../../test-support/git-test-fixture.ts";

import { prepareRetainedPlanningFixture } from "@runwield/plans/testing/retained-planning";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { makeManagedSessionFixture } from "../../../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { WorkspaceSessionContinuationService } from "../../../workspace/server/session-continuation.ts";
import { prepareSequenceReviewPresentation, prepareSequenceReviewVersion } from "@runwield/plans/retained-plan-review";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime,
} from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";

for (const next of ["recover", "later", "feedback", "new-request"] as const) {
    test(`terminal Sequence approval supports ${next === "recover" ? "fresh Session recovery before execution starts" : next === "new-request" ? "a new Router request in the same Session" : `a deliberate second review for ${next}`}`, async () => {
        await withRuntimeCommandFixture(
            "reopen-terminal-sequence-run-",
            async ({ homeDir, projectRoot, setModelResponseFactory, setModelResponseFactories }) => {
                const name = "terminal-sequence";
                const first = `${name}/first`;
                const planId = "terminal-sequence-id";
                await seedPlan(projectRoot, name, "# Sequence", {
                    planId,
                    classification: "PROJECT",
                    type: "sequence",
                    status: "draft",
                });
                await seedPlan(projectRoot, first, "# First", {
                    parentPlan: name,
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    order: 1,
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                const sessionStore = openOwnerCoordinationStore({ dbPath: join(homeDir, "terminal-owner.sqlite3") });
                const runtime = createSessionRuntime({ sessionStore, ownerProcessKind: "test" });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
                    let reviews = 0;
                    let action: "run" | "later" | "feedback" = "run";
                    runtime.setInteractionAdapter(sessionId, {
                        async requestInteraction(request) {
                            assertEquals(request.type, RuntimeInteractionTypes.PLAN_REVIEW);
                            const { sequenceDocuments, displayedVersion } = request._meta ?? {};
                            assert(sequenceDocuments && displayedVersion);
                            const scripted = createScriptedReviewBrowser(
                                action === "feedback" ? "feedback" : "decision",
                                {
                                    approved: action !== "feedback",
                                    ...(action === "feedback"
                                        ? { feedback: "Revise the first child before running." }
                                        : { approvalAction: action }),
                                    documents: sequenceDocuments.map(({ planId, plan }) => ({
                                        planId,
                                        plan:
                                            action === "run" && planId !== displayedVersion.planId
                                                ? plan.replace("# First", "# Approved first")
                                                : plan,
                                    })),
                                },
                            );
                            const terminal = await submitPlanForReview({
                                cwd: projectRoot,
                                planName: name,
                                planPath: sequenceDocuments[0].planPath,
                                sequenceDocuments,
                                displayedVersion,
                                browser: scripted.browser,
                            });
                            assert(terminal.sequenceDecision && terminal.documentRevision);
                            assertEquals(terminal.approved, action !== "feedback");
                            assertEquals("committedPlanReview" in terminal, false);
                            assertEquals(scripted.urls.length, 1);
                            reviews++;
                            return { outcome: terminal.approved ? "accepted" : "selected", _meta: terminal };
                        },
                    });
                    const reviewThroughArchitect = () =>
                        runtime.runPlanningAgent(sessionId, {
                            agentName: "architect",
                            initialRequest: "Present the saved Sequence for review.",
                            planName: name,
                            intent: "review",
                        });
                    setModelResponseFactory(() =>
                        fauxAssistantMessage(fauxToolCall("plan_written", { planName: name })),
                    );
                    const original = await reviewThroughArchitect();
                    assertEquals(original.outcome, "approved_execute");
                    const approval = original.approval;
                    assert(approval?.sequenceReview && approval.reviewOperationId);
                    assertEquals(approval.reviewOperationId, approval.sequenceReview.operationId);
                    assertEquals(original.planName, first);
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load(first))?.attrs.status,
                        "ready_for_work",
                    );
                    assertEquals(
                        await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                        undefined,
                    );

                    if (next === "new-request") {
                        const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                        assert(managed);
                        const savedReview = sessionStore.getLastPlanReview(
                            managed.runwieldSessionId,
                            managed.projectId,
                        );
                        assertEquals(savedReview?.planName, name);
                        const request = "Plan an unrelated data export for account settings.";
                        let receivedNewRequest = false;
                        const receivedBy: string[] = [];
                        await runtime.switchAgent(sessionId, { agentName: "router" });
                        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                        const respond: FauxResponseFactory = (context) => {
                            const systemPrompt = getCurrentSystemPrompt(context.messages);
                            if (systemPrompt.includes("Your ONLY job is to identify the Routing Intent")) {
                                receivedBy.push("router");
                                return fauxAssistantMessage(
                                    fauxToolCall("triage_report", {
                                        routingIntent: "PLANNED_CHANGE",
                                        workKind: "FEATURE",
                                        complexity: "MEDIUM",
                                        summary: "Design account export",
                                        sessionName: "Account export",
                                    }),
                                );
                            }
                            if (systemPrompt.includes("You are the Planner")) {
                                receivedBy.push("planner");
                                receivedNewRequest = JSON.stringify(context.messages).includes(request);
                                return fauxAssistantMessage(
                                    fauxText("The export Plan needs a data retention decision."),
                                );
                            }
                            receivedBy.push("other agent");
                            return fauxAssistantMessage(fauxText("No implementation happened."));
                        };
                        setModelResponseFactories(Array.from({ length: 5 }, () => respond));
                        const routed = await runtime.promptUserTurn(sessionId, {
                            initialRequest: request,
                            initialImages: [],
                        });
                        assertEquals(routed.ok, true, JSON.stringify(routed));
                        assertEquals(receivedNewRequest, true, `Model calls: ${receivedBy.join(", ")}`);
                        assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "planner");
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                            undefined,
                        );
                        const pending = await checkoutPlanReview.recoverNativeSequenceHandoff(
                            projectRoot,
                            planId,
                            name,
                        );
                        assertEquals(pending?.sequence?.approvalReference, approval.sequenceReview);
                        const selected = await runtime.runPlanningAgent(sessionId, {
                            agentName: "architect",
                            initialRequest: "Continue the saved Sequence.",
                            intent: "resume",
                            planName: name,
                        });
                        assertEquals(selected.outcome, "approved_execute");
                        assertEquals(selected.approval?.reviewOperationId, approval.reviewOperationId);

                        return;
                    }

                    if (next !== "recover") {
                        action = next;
                        let receivedFeedback = false;
                        setModelResponseFactory((context) => {
                            receivedFeedback = JSON.stringify(context.messages).includes(
                                "Revise the first child before running.",
                            );
                            return fauxAssistantMessage(fauxText("I will address the review feedback."));
                        });
                        const saved = await runtime.reviewSavedPlan(sessionId, planId);
                        assertEquals(saved.kind, next === "later" ? "saved" : "no_call");
                        assertEquals(reviews, 2);
                        assertEquals(receivedFeedback, next === "feedback");
                        assertEquals(
                            await checkoutPlanReview.recoverNativeSequenceHandoff(projectRoot, planId, name),
                            undefined,
                        );
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                            undefined,
                        );
                        return;
                    }

                    // The first Session accepted the review. A fresh Session recovers its pending execution.
                    const { sessionId: fresh } = await runtime.createSession({ cwd: projectRoot });
                    runtime.setInteractionAdapter(fresh, {
                        requestInteraction() {
                            throw new Error("The accepted terminal answer must not prompt for approval again.");
                        },
                    });
                    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                    setModelResponseFactory(() => fauxAssistantMessage(fauxText("Continuing the approved child.")));
                    const resumed = await runtime.runPlanningAgent(fresh, {
                        intent: "resume",
                        planName: name,
                        agentName: "architect",
                        initialRequest: "Continue the saved Sequence.",
                    });
                    assertEquals(resumed.outcome, "approved_execute");
                    assertEquals(resumed.approval?.reviewOperationId, approval.reviewOperationId);
                    assert(resumed.approval && resumed.planName);
                    assertEquals(await runtime.recoverAcceptedPlanReview(fresh), "handled");
                    assertEquals(reviews, 1);
                    const child = await checkoutPlanDocuments.open(projectRoot).load(first);
                    assertEquals(child?.body, "# Approved first");
                    assertEquals(child?.attrs.status, "in_progress");
                    assertEquals(
                        await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                        approval.reviewOperationId,
                    );
                    assertEquals(
                        await checkoutPlanReview.recoverNativeSequenceHandoff(projectRoot, planId, name),
                        undefined,
                    );
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    sessionStore.close();
                }
            },
        );
    });
}

const repoFixture = defineGitFixture(async (repo) => {
    return await withRetainedPlanFixture(repo, async () => {
        await fsWriteFile(join(repo, "README.md"), "base\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "base"]);
        await git(repo, ["switch", "-c", "review-target"]);
        await seedPlan(repo, "sequence", "# Sequence\n\n## Context\n\nReview the set.\n", {
            planId: "sequence-id",
            classification: "PROJECT",
            type: "sequence",
            status: "draft",
            targetBranch: "review-target",
            affectedPaths: [],
        });
        await seedPlan(repo, "sequence/first", "# First\n\n## Context\n\nReview this child.\n", {
            planId: "first-id",
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "sequence",
            order: 1,
            dependencies: [],
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
            targetBranch: "review-target",
        });
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "sequence"]);
        await git(repo, ["switch", "main"]);
    });
});

test("reopened Sequence refreshes and applies the complete group from its registered planning worktree", async () => {
    await withRuntimeCommandFixture("reopen-worktree-sequence-", async ({ homeDir }) => {
        const repo = await repoFixture.checkout();
        return await withRetainedPlanFixture(repo, async () => {
            const planning = await prepareRetainedPlanningFixture(repo, "sequence", {
                planId: "sequence-id",
                targetBranch: "review-target",
            });
            assertEquals(await checkoutPlanDocuments.open(repo).load("sequence"), null);
            for (const id of ["sequence-id", "first-id"]) {
                const evidence = await loadPlanActionEvidence(planning.entry.path, id);
                assertEquals(evidence.kind, "success", JSON.stringify({ id, evidence }));
            }
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            try {
                const { sessionId } = await runtime.createSession({ cwd: repo });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: "First review",
                    _meta: { planId: "sequence-id", planName: "sequence", planningAgentName: "planner" },
                });
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request) {
                        if (request.type !== RuntimeInteractionTypes.PLAN_REVIEW) return { outcome: "canceled" };
                        assert(request._meta?.displayedVersion);
                        const documents = request._meta.sequenceDocuments!;
                        const result = await submitPlanForReview({
                            cwd: String(request._meta.cwd),
                            planName: "sequence",
                            planPath: documents[0].planPath,
                            sequenceDocuments: documents,
                            displayedVersion: request._meta.displayedVersion,
                            browser: {
                                async open(url) {
                                    const before = await readReviewPagePayload(url);
                                    const child = (await checkoutPlanDocuments
                                        .open(planning.entry.path)
                                        .load("sequence/first"))!;
                                    await fsWriteFile(
                                        child.path,
                                        child.markdown.replace("Review this child.", "Review the updated child."),
                                    );
                                    const after = await readReviewPagePayload(url);
                                    assertStringIncludes(
                                        after.sequenceDocuments?.[1].plan || "",
                                        "Review the updated child.",
                                    );
                                    const endpoint = new URL(url);
                                    endpoint.pathname = "/api/review/decision";
                                    const answer = (snapshot: typeof before) =>
                                        fetch(endpoint, {
                                            method: "POST",
                                            body: JSON.stringify({
                                                documentRevision: snapshot.documentRevision,
                                                approved: true,
                                                approvalAction: "later",
                                                documents: snapshot.sequenceDocuments?.map(({ planId, plan }) => ({
                                                    planId,
                                                    plan,
                                                })),
                                            }),
                                        });
                                    assertEquals((await answer(before)).status, 409);
                                    const accepted = await answer(after);
                                    assertEquals(accepted.status, 200, await accepted.text());
                                    return true;
                                },
                            },
                        });
                        return { outcome: "accepted", _meta: result };
                    },
                });
                const result = await runtime.reopenPlanReview(sessionId);
                assertEquals(result.kind, "complete", result.message);
                assertEquals(
                    (await checkoutPlanDocuments.open(planning.entry.path).load("sequence"))?.attrs.status,
                    "ready_for_work",
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(planning.entry.path).load("sequence/first"))?.attrs.status,
                    "ready_for_work",
                );
                assertStringIncludes(
                    (await checkoutPlanDocuments.open(planning.entry.path).load("sequence/first"))?.body || "",
                    "Review the updated child.",
                );
                assertEquals(await checkoutPlanDocuments.open(repo).load("sequence"), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
});

test("reopened retained Sequence runs the approved child from a Session opened on the primary checkout", async () => {
    await withRuntimeCommandFixture("reopen-retained-sequence-run-", async ({ homeDir, setModelResponseFactory }) => {
        const repo = await repoFixture.checkout();
        await withRetainedPlanFixture(repo, async () => {
            const name = "sequence";
            const childName = "sequence/first";
            const planning = await prepareRetainedPlanningFixture(repo, name, {
                planId: "sequence-id",
                targetBranch: "review-target",
            });
            assertEquals(await checkoutPlanDocuments.open(repo).load(name), null);
            assertEquals(await checkoutPlanDocuments.open(repo).load(childName), null);
            const before = await loadPlanActionEvidence(repo, "first-id");
            assertEquals(before.kind === "success" && before.evidence.worktree.kind, "none");

            let engineerRequest = "";
            setModelResponseFactory((context) => {
                if (getCurrentSystemPrompt(context.messages).includes("Engineer")) {
                    engineerRequest = JSON.stringify(context.messages);
                }
                return fauxAssistantMessage(fauxText("I started work on the approved child."));
            });
            const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            try {
                const { sessionId } = await runtime.createSession({ cwd: repo });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: "First review",
                    _meta: { planId: "sequence-id", planName: name, planningAgentName: "planner" },
                });

                const approvedText = "Implement the reviewed retained child.";
                const approvedFeedback = "Honor the retained Sequence review.";
                let displayedChildren: string[] = [];
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request) {
                        if (request.type !== RuntimeInteractionTypes.PLAN_REVIEW) return { outcome: "canceled" };
                        const { cwd, displayedVersion, sequenceDocuments } = request._meta ?? {};
                        assert(cwd && displayedVersion && sequenceDocuments);
                        assertEquals(cwd, planning.entry.path);
                        displayedChildren = sequenceDocuments.map(({ planId }) => planId);
                        const browser = createScriptedReviewBrowser("decision", {
                            approved: true,
                            approvalAction: "run",
                            feedback: approvedFeedback,
                            documents: sequenceDocuments.map(({ planId, plan }) => ({
                                planId,
                                plan: planId === "first-id" ? plan.replace("Review this child.", approvedText) : plan,
                            })),
                        });
                        const answer = await submitPlanForReview({
                            cwd,
                            planName: name,
                            planPath: sequenceDocuments[0].planPath,
                            displayedVersion,
                            sequenceDocuments,
                            browser: browser.browser,
                        });
                        assertEquals(answer.approved, true);
                        return { outcome: "accepted", _meta: answer };
                    },
                });

                const result = await runtime.reopenPlanReview(sessionId);
                assertEquals(result.kind, "complete", result.message);
                assertEquals(displayedChildren, ["sequence-id", "first-id"]);
                const current = await loadPlanActionEvidence(repo, "first-id");
                assert(current.kind === "success", JSON.stringify(current));
                assert(current.evidence.worktree.kind === "attempt", "The Run approval did not start a child attempt.");
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assert(managed);
                const executionAssociation = store
                    .listSessionPlanAssociations(managed.runwieldSessionId, managed.projectId)
                    .find(({ planId, purpose }) => planId === "first-id" && purpose === "execution");
                assert(executionAssociation?.reviewOperationId, "The attempt lost the accepted review identity.");
                assertEquals(executionAssociation.reviewAttemptId, current.evidence.worktree.id);
                const { documentRoot, plan } = await checkoutPlanLocations.inspect(repo, childName);
                assert(documentRoot !== repo && documentRoot !== planning.entry.path);
                assertEquals(plan?.attrs.planId, "first-id");
                assertEquals(plan?.attrs.status, "in_progress");
                assertEquals(plan?.attrs.executionMode, "worktree");
                assertStringIncludes(plan?.body || "", approvedText);
                assertStringIncludes(engineerRequest, approvedText);
                assertStringIncludes(engineerRequest, approvedFeedback);
                assertEquals(await checkoutPlanDocuments.open(repo).load(childName), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
});

test("Approve & Run executes the first Sequence child saved only in its planning worktree", async () => {
    await withRuntimeCommandFixture("reopen-worktree-sequence-run-", async (fixture) => {
        const { homeDir, setModelMessages, setModelResponseFactory } = fixture;
        const repo = await repoFixture.checkout();
        return await withRetainedPlanFixture(repo, async () => {
            const planning = await prepareRetainedPlanningFixture(repo, "sequence", {
                planId: "sequence-id",
                targetBranch: "review-target",
            });
            await seedPlan(planning.entry.path, "sequence/second", "# Deferred second child", {
                planId: "second-id",
                classification: "PLANNED_CHANGE",
                status: "draft",
                parentPlan: "sequence",
                order: 2,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                targetBranch: "review-target",
            });
            assertEquals(await checkoutPlanDocuments.open(repo).load("sequence/first"), null);
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const sessionHost = new SessionHost();
            const runtime = new InteractiveSessionRuntime({
                sessionHost,
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: repo });
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        if (request.type !== RuntimeInteractionTypes.PLAN_REVIEW) return { outcome: "canceled" };
                        const documents = request._meta?.sequenceDocuments as SequenceReviewPresentation[];
                        return {
                            outcome: "accepted",
                            _meta: {
                                sequenceDecision: {
                                    approved: true,
                                    approvalAction: "run",
                                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                                },
                            },
                        };
                    },
                });
                setModelResponseFactory(() =>
                    fauxAssistantMessage(fauxToolCall("plan_written", { planName: "sequence" })),
                );
                const result = await runtime.runPlanningAgent(sessionId, {
                    planName: "sequence",
                    agentName: "architect",
                    initialRequest: "Present the retained Sequence for review.",
                    intent: "review",
                    cwd: planning.entry.path,
                });
                assertEquals(result.outcome, "approved_execute");
                assertEquals(result.planName, "sequence/first");
                assertEquals(result.approval?.planId, "first-id");
                assertEquals(
                    (await checkoutPlanDocuments.open(planning.entry.path).load("sequence/first"))?.attrs.status,
                    "ready_for_work",
                );
                assertEquals(await checkoutPlanDocuments.open(repo).load("sequence/first"), null);
                const childWorkflow = await openCheckoutWorkflow({
                    cwd: repo,
                    planName: "sequence/first",
                    planId: "first-id",
                });
                const progress = await childWorkflow.readProgress();
                assertEquals(progress?.status, "ready_for_work");
                assertEquals(progress?.attemptId, undefined);
                assertEquals(await checkoutPlanDocuments.open(repo).load("sequence"), null);

                let planningPrompts = 0;
                setModelResponseFactory(() => {
                    planningPrompts++;
                    return fauxAssistantMessage(fauxText("An unrelated Plan needs more detail."));
                });
                const approval = result.approval;
                assert(approval?.sequenceReview);
                const verified = await checkoutPlanApproval.readSequenceApprovalByReference(
                    repo,
                    approval.sequenceReview,
                );
                assert(verified?.documents);
                assertEquals(
                    verified.documents.map(({ planId }) => planId),
                    ["sequence-id", "first-id", "second-id"],
                );
                for (const planName of ["sequence", "sequence/first"]) {
                    const { sessionId: fresh } = await runtime.createSession({ cwd: repo });
                    const conversation = sessionHost.requireSession(fresh).planReviewConversations;
                    for (const { planId } of verified.documents)
                        assertEquals(conversation.getReviewBase(planId), undefined);
                    runtime.setInteractionAdapter(fresh, {
                        requestInteraction() {
                            throw new Error("The saved approval must not prompt for another review.");
                        },
                    });
                    const resumed = await runtime.runPlanningAgent(fresh, {
                        planName,
                        agentName: "architect",
                        initialRequest: "Resume the saved review from the primary checkout.",
                        intent: "resume",
                    });
                    assertEquals(resumed.outcome, "approved_execute");
                    assertEquals(resumed.planName, "sequence/first");
                    assertEquals(resumed.approval?.sequenceReview, approval.sequenceReview);
                    for (const { planId, frontmatter, body } of verified.documents) {
                        assertEquals(conversation.getReviewBase(planId), { attrs: frontmatter, body });
                    }
                    const managed = runtime.getSessionSnapshot(fresh)?.managed;
                    assert(managed);
                    assertEquals(
                        store.getLastPlanReview(managed.runwieldSessionId, managed.projectId)?.planningAgentName,
                        "architect",
                    );
                }
                assertEquals(planningPrompts, 0);

                const { sessionId: unrelated } = await runtime.createSession({ cwd: repo });
                const request = "Resume planning the unrelated export.";
                setModelResponseFactory((context) => {
                    planningPrompts++;
                    assert(JSON.stringify(context.messages).includes(request));
                    return fauxAssistantMessage(fauxText("The export needs a choice of retention period."));
                });
                const separate = await runtime.runPlanningAgent(unrelated, {
                    planName: "unrelated-export",
                    agentName: "planner",
                    initialRequest: request,
                    intent: "resume",
                });
                assertEquals(separate.outcome, "no_call");
                assert(planningPrompts > 0);
                assertEquals(runtime.getSessionSnapshot(unrelated)?.activeAgent, "planner");
                assertEquals(await checkoutPlanAccess.readExecutionAttemptId(repo, approval.planId), undefined);

                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Child implemented." })),
                ]);
                const sessionManager = SessionManager.inMemory(repo);
                const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: repo });
                hostedSession.setRootSessionManager(sessionManager);
                const execution = await executePlan({
                    planName: "sequence/first",
                    triageMeta: result.triageMeta,
                    approvalEvidence: await checkoutPlanApproval.readExecutionEvidence(
                        repo,
                        "sequence/first",
                        approval,
                    ),
                    sessionManager,
                    hostedSession,
                });
                assertEquals(execution.executionComplete, true, execution.error);
                const executionCwd = execution.executionContext?.executionCwd;
                assert(executionCwd && executionCwd !== repo);
                assertEquals(
                    (await checkoutPlanDocuments.open(executionCwd).load("sequence/first"))?.attrs.status,
                    "implemented",
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(executionCwd).load("sequence"))?.attrs.planId,
                    "sequence-id",
                );
                assertEquals(await checkoutPlanDocuments.open(repo).load("sequence/first"), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
});

test("plan_written reopens a meaningfully edited child after a fresh named Sequence resume", async () => {
    await withRuntimeCommandFixture("resume-worktree-sequence-then-edit-", async ({ homeDir }) => {
        const repo = await repoFixture.checkout();
        return await withRetainedPlanFixture(repo, async () => {
            const parentName = "sequence";
            const childName = "sequence/first";
            const planning = await prepareRetainedPlanningFixture(repo, parentName, {
                planId: "sequence-id",
                targetBranch: "review-target",
            });
            const cwd = planning.entry.path;
            const documents = await prepareSequenceReviewPresentation(cwd, parentName);
            const version = await prepareSequenceReviewVersion(cwd, parentName, documents);
            const accepted = await checkoutPlanReview.accept(cwd, version, {
                approved: true,
                approvalAction: "run",
                documents: documents.map(({ planId, plan }) => ({ planId, plan })),
            });
            const reference = accepted.sequence?.approvalReference;
            assert(reference, accepted.feedback ?? "The Sequence approval did not save its reference.");
            const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            try {
                const { sessionId } = await runtime.createSession({ cwd: repo });
                const resumed = await runtime.runPlanningAgent(sessionId, {
                    planName: childName,
                    agentName: "architect",
                    initialRequest: "Resume the reviewed child.",
                    intent: "resume",
                });
                assertEquals(resumed.approval?.sequenceReview, reference);

                const child = await checkoutPlanDocuments.open(cwd).load(childName);
                assert(child);
                const edit = "Read the account scope before exporting records.";
                await fsWriteFile(child.path, `${child.markdown}\n${edit}\n`);
                const edited = await checkoutPlanDocuments.open(cwd).load(childName);
                assert(edited);
                assertEquals(edited.attrs.status, "ready_for_work");
                assertStringIncludes(edited.body, edit);

                const reopen = {
                    event: "review_reopened" as const,
                    planName: childName,
                    expectedPlanId: "first-id",
                    expectedRevision: edited.revision,
                };
                await assertRejects(() => recordPlanEvent({ ...reopen, cwd: repo }), Error, "Start planning");
                await assertRejects(
                    () => recordPlanEvent({ ...reopen, cwd, expectedPlanId: reference.planId }),
                    Error,
                    "changed Plan ID",
                );
                await assertRejects(
                    () => recordPlanEvent({ ...reopen, cwd, expectedRevision: child.revision }),
                    Error,
                    "Plan changed on disk after this operation loaded it.",
                );
                assertEquals(await checkoutPlanDocuments.open(cwd).load(childName), edited);

                const presentations: SequenceReviewPresentation[][] = [];
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        assertEquals(request.type, RuntimeInteractionTypes.PLAN_REVIEW);
                        const presented = request._meta?.sequenceDocuments;
                        assert(presented);
                        presentations.push(presented);
                        return {
                            outcome: "accepted",
                            _meta: {
                                sequenceDecision: {
                                    approved: true,
                                    approvalAction: "later",
                                    documents: presented.map(({ planId, plan }) => ({ planId, plan })),
                                },
                            },
                        };
                    },
                });
                const reviewed = await runtime.reviewSavedPlan(sessionId, reference.planId);
                assertEquals(presentations.length, 1);
                const [[parent, first]] = presentations;
                assertEquals(parent.planName, parentName);
                assertEquals(parent.frontmatter.status, "ready_for_work");
                assertEquals(first.planName, childName);
                assertEquals(first.frontmatter.status, "draft");
                assertStringIncludes(first.body, edit);
                assertEquals(reviewed.kind, "saved");
                assertEquals(await checkoutPlanAccess.readExecutionAttemptId(repo, "first-id"), undefined);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
});

test("Workspace accepts a live Sequence group decision from a registered planning worktree", async () => {
    await withRuntimeCommandFixture("workspace-worktree-sequence-", async ({ homeDir }) => {
        const repo = await repoFixture.checkout();
        return await withRetainedPlanFixture(repo, async () => {
            const planning = await prepareRetainedPlanningFixture(repo, "sequence", {
                planId: "sequence-id",
                targetBranch: "review-target",
            });
            const documents = await prepareSequenceReviewPresentation(planning.entry.path, "sequence");
            assertEquals(await checkoutPlanDocuments.open(repo).load("sequence"), null);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot: repo });
            const store = fixture.openStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const storeUrl = new URL("../../../../packages/owner-coordination/index.ts", import.meta.url).href;
            const runtimeUrl = import.meta.resolve("@runwield/session-runtime/services");
            const code = `
            import { openOwnerCoordinationStore } from ${JSON.stringify(storeUrl)};
            import { createInteractiveSessionRuntime as createSessionRuntime } from ${JSON.stringify(runtimeUrl)};
            import { withRetainedPlanFixture } from ${JSON.stringify(new URL("../../../../test-support/integration/plans/testing/retained-plan-fixture.ts", import.meta.url).href)};
            await withRetainedPlanFixture(${JSON.stringify(repo)}, async () => {
            const store = openOwnerCoordinationStore({ dbPath: ${JSON.stringify(fixture.dbPath)} });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const session = store.getSessionById(${JSON.stringify(fixture.session.runwieldSessionId)});
            const adopted = runtime.adoptManagedSession({ session, generation: 0 });
            runtime.setInteractionAdapter(adopted.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (_request, signal) => new Promise(resolve => {
                    signal.addEventListener("abort", () => resolve({ outcome: "canceled" }), { once: true });
                }),
            });
            try {
                const answer = await runtime.requestInteraction(adopted.sessionId, {
                    type: "plan_review", prompt: "Review Sequence",
                    _meta: { planId: "sequence-id", planName: "sequence", planningAgentName: "planner",
                        sequenceDocuments: ${JSON.stringify(documents)} },
                });
                console.log(JSON.stringify(answer));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
            });
        `;
            const child = spawnNativeProcess(process.execPath, {
                args: runtimeSourceArgs([
                    "eval",
                    "--config",
                    fileURLToPath(new URL("../../../../deno.json", import.meta.url)),
                    code,
                ]),
                cwd: repo,
                stdout: "piped",
                stderr: "piped",
                stdin: "null",
            });
            const outputPromise = collectProcessOutput(child);
            let finished = false;
            try {
                let operation: Awaited<ReturnType<typeof service.liveSession>>["operation"] = null;
                for (let index = 0; index < 400; index++) {
                    operation = (
                        await service.liveSession(fixture.project.projectId, fixture.session.runwieldSessionId)
                    ).operation;
                    if (operation?.liveInteraction?.request?.reviewUrl) break;
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
                assert(operation?.liveInteraction?.request?.reviewUrl, "The Sequence review must appear in Workspace");
                const browserOperation = JSON.stringify(operation);
                for (const field of ["packageInput", "reviewVersion", "displayedVersion", "planReviewVersion"]) {
                    assert(!browserOperation.includes(`"${field}"`), `Live review disclosed ${field}`);
                }
                const decision = {
                    approved: true,
                    approvalAction: "later" as const,
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                };
                const response = await service.answerInteraction({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    operationId: operation.operationId,
                    interactionId: operation.liveInteraction.interactionId,
                    requestId: "group-decision",
                    response: { outcome: "accepted", _meta: decision },
                });
                assertEquals(response.status, "accepted");
                const output = await outputPromise;
                finished = true;
                assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
                assertEquals(
                    JSON.parse(new TextDecoder().decode(output.stdout).trim())._meta.sequenceDecision.approved,
                    true,
                );
                assertEquals(await checkoutPlanDocuments.open(repo).load("sequence"), null);
            } finally {
                if (!finished) {
                    child.kill("SIGTERM");
                    await outputPromise.catch(() => {});
                }
                service.close();
                store.close();
                await fixture.cleanup();
            }
        });
    });
});
