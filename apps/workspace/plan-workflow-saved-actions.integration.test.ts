import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { prepareSequenceReviewPresentation, prepareSequenceReviewVersion } from "@runwield/plans/retained-plan-review";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { fauxAssistantMessage, fauxText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createOwnerWorkspaceApp } from "./server.ts";
import { rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import type { ReviewDecisionBody } from "../../test-support/browser-review/scripted-review-browser.ts";
import type { OwnerPlanProgress } from "./server/owner-plan-progress.ts";
import type { WorkspacePlanReviewStarted } from "./server/session-continuation.ts";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { savePlanWithController as savePlan } from "../../test-support/integration/plans/testing/plan-controller-fixture.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerProjectPlanProgressApi } from "./routes/owner-api.ts";
import { ownerPlanContinuationApi } from "./routes/owner-plan-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";

interface FixturePlanProgress extends OwnerPlanProgress {
    expectedRevision: string;
}

type WorkspaceReviewRequest =
    | { action: "review_plan"; requestId: string }
    | { requestId: string; response: ReviewDecisionBody & { documentRevision: string } };

const repository = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n" });

for (const choice of ["later", "feedback"] as const) {
    test(`Workspace Review Plan opens a pending Sequence for ${choice} without continuing its old Run`, async () => {
        await withRuntimeCommandFixture(
            "workspace-explicit-sequence-review-",
            async ({ projectRoot, setModelResponseFactory }) => {
                const store = openOwnerCoordinationStore();
                const project = store.projects.register({ root: projectRoot });
                const origin = "http://127.0.0.1:8787";
                const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
                const service = app.sessionContinuation;
                const request = store.createPairingRequest();
                store.approvePairingRequest(request.code);
                const device = store.claimPairingRequest(request.proof);
                const cookie = `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`;
                const post = (path: string, payload: WorkspaceReviewRequest) =>
                    app.handler()(
                        new Request(new URL(path, origin), {
                            method: "POST",
                            headers: {
                                cookie,
                                "x-runwield-csrf": device.csrf,
                                "content-type": "application/json",
                                origin,
                            },
                            body: JSON.stringify(payload),
                        }),
                    );
                const name = "sequence";
                const first = "sequence/first";
                const planId = "workspace-review-sequence";
                try {
                    await savePlan(projectRoot, name, "# Sequence", {
                        planId,
                        classification: "PROJECT",
                        type: "sequence",
                        status: "draft",
                    });
                    await savePlan(projectRoot, first, "# First step", {
                        parentPlan: name,
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        order: 1,
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                    });
                    const documents = await prepareSequenceReviewPresentation(projectRoot, name);
                    const displayed = await prepareSequenceReviewVersion(projectRoot, name, documents);
                    const accepted = await checkoutPlanReview.applySequence(projectRoot, displayed, {
                        approved: true,
                        approvalAction: "run",
                        documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                    });
                    const prior = accepted.sequence?.approvalReference;
                    assertExists(prior);
                    const pending = await checkoutPlanReview.recoverNativeSequenceHandoff(projectRoot, planId, name);
                    assertEquals(pending?.sequence?.approvalReference, prior);
                    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                    const turns: string[] = [];
                    setModelResponseFactory(({ messages }) => {
                        turns.push(getCurrentSystemPrompt(messages));
                        return fauxAssistantMessage(fauxText("I will address the Sequence feedback."));
                    });
                    const path = `/api/owner/projects/${project.projectId}/plans/${planId}/workflow`;
                    const payload = { action: "review_plan", requestId: "open-current-sequence" } as const;
                    const response = await post(path, payload);
                    const opened: WorkspacePlanReviewStarted = await response.json();
                    assertEquals(response.status, 202, JSON.stringify(opened));
                    assertExists(opened.reviewUrl);
                    const operation = service.getOperation(opened.operationId);
                    assertExists(operation.runwieldSessionId);
                    assertExists(operation.liveInteraction);
                    const { interactionId } = operation.liveInteraction;
                    const review = await service.getLivePlanReview({
                        projectId: project.projectId,
                        runwieldSessionId: operation.runwieldSessionId,
                        operationId: opened.operationId,
                        interactionId,
                        planId,
                    });
                    const source = review?.request.planReview;
                    assertExists(source?.documentRevision);
                    assertExists(source.sequenceDocuments);
                    assertEquals(
                        source.sequenceDocuments.map(({ planName }) => planName),
                        [name, first],
                    );
                    assertEquals(turns.length, 0);
                    assertEquals(
                        await checkoutPlanAccess.readExecutionAttemptId(projectRoot, documents[1].planId),
                        undefined,
                    );
                    const retry = await post(path, payload);
                    assertEquals(retry.status, 202);
                    assertEquals((await retry.json()).operationId, opened.operationId);
                    const answer = await post(
                        `/api/owner/projects/${project.projectId}/session-operations/${opened.operationId}/interactions/${interactionId}/answer`,
                        {
                            requestId: "answer-current-sequence",
                            response: {
                                documentRevision: source.documentRevision,
                                ...(choice === "later"
                                    ? { approved: true, approvalAction: "later" }
                                    : { approved: false, feedback: "Revise the first step." }),
                                documents: source.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })),
                            },
                        },
                    );
                    assertEquals(answer.status, 202, await answer.text());
                    const completion = Promise.withResolvers<void>();
                    const unsubscribe = service.subscribeOperationChanges(opened.operationId, (status) => {
                        if (status !== "running" && status !== "accepted") completion.resolve();
                    });
                    const timeout = setTimeout(
                        () => completion.reject(new Error(JSON.stringify(service.getOperation(opened.operationId)))),
                        60_000,
                    );
                    try {
                        await completion.promise;
                    } finally {
                        clearTimeout(timeout);
                        unsubscribe();
                    }
                    const settled = service.getOperation(opened.operationId);
                    assertEquals(settled.status, "completed", JSON.stringify(settled));
                    assertEquals(turns.length, choice === "later" ? 0 : 1);
                    if (choice === "feedback") assertStringIncludes(turns[0], "You are the Architect");
                    assertEquals(
                        await checkoutPlanAccess.readExecutionAttemptId(projectRoot, documents[1].planId),
                        undefined,
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load(first))?.attrs.status,
                        choice === "later" ? "ready_for_work" : "draft",
                    );
                    assertEquals(
                        await checkoutPlanReview.recoverNativeSequenceHandoff(projectRoot, planId, name),
                        undefined,
                    );
                } finally {
                    await app.close();
                    store.close();
                }
            },
        );
    });
}

for (const withSession of [false, true]) {
    test(`Workspace resumes a held Plan ${withSession ? "with" : "without"} a Session, then offers review`, async () => {
        await withRuntimeCommandFixture("workspace-held-", async () => {
            const root = await repository.checkout();
            const store = openOwnerCoordinationStore();
            const project = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                await savePlan(root, "held", "# Held Plan\n", {
                    planId: "held-id",
                    status: "on_hold",
                    heldFromStatus: "ready_for_work",
                    classification: "PLANNED_CHANGE",
                    executionAgent: "engineer",
                    holdStalenessBaseline: "saved-baseline",
                });
                let sessionId: string | undefined;
                if (withSession) {
                    const created = await runtime.createSession({ cwd: root });
                    await runtime.recordPlanAssociation(created.sessionId, {
                        planId: "held-id",
                        planName: "held",
                        purpose: "planning",
                    });
                    sessionId = runtime.getSessionSnapshot(created.sessionId).managed.runwieldSessionId;
                    await runtime.closeAllSessionsWhenIdle();
                }
                const params = { projectId: project.projectId, planId: "held-id", runwieldSessionId: sessionId };
                const state = { store, sessionContinuation: service };
                const progress: FixturePlanProgress = await (
                    await ownerProjectPlanProgressApi({
                        req: new Request("http://workspace.local/progress"),
                        params,
                        state,
                    })
                ).json();
                assertEquals(progress.canResume, true, JSON.stringify(progress));
                assertExists(progress.expectedRevision);
                const presentation = buildWorkflowPresentation({
                    status: progress.plan.status,
                    canResume: progress.canResume,
                });
                assertEquals(presentation.action.kind, "resume_from_hold");
                const action = async (acceptResumeWarnings: boolean, expectedRevision = progress.expectedRevision) => {
                    const req = new Request("http://workspace.local/workflow", {
                        method: "POST",
                        body: JSON.stringify({
                            action: "resume_from_hold",
                            planId: "held-id",
                            requestId: crypto.randomUUID(),
                            expectedRevision,
                            expectedGeneration: progress.expectedGeneration,
                            acceptResumeWarnings,
                        }),
                    });
                    return await (withSession ? ownerSessionPlanWorkflowApi : ownerPlanContinuationApi)({
                        req,
                        params,
                        state,
                    });
                };
                const warning = await action(false);
                assertEquals(warning.status, 409);
                assertEquals((await warning.json()).requiresConfirmation, true);
                assertEquals((await checkoutPlanDocuments.open(root).load("held")).attrs.status, "on_hold");
                const stale = await action(true, "stale-revision");
                assertEquals(stale.status, 409);
                assertEquals((await checkoutPlanDocuments.open(root).load("held")).attrs.status, "on_hold");
                const restored = await action(true);
                assertEquals(restored.status, 200, await restored.text());
                assertEquals((await checkoutPlanDocuments.open(root).load("held")).attrs.status, "ready_for_work");
                const refreshed: FixturePlanProgress = await (
                    await ownerProjectPlanProgressApi({
                        req: new Request("http://workspace.local/progress"),
                        params,
                        state,
                    })
                ).json();
                assertEquals(
                    buildWorkflowPresentation({ status: refreshed.plan.status, canResume: refreshed.canResume }).action
                        .kind,
                    "review_plan",
                );
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(root, { recursive: true });
            }
        });
    });
}

test("Workspace opens saved Plan review without a Session, deduplicates concurrent requests, and remembers retries", async () => {
    await withRuntimeCommandFixture("workspace-unassociated-", async ({ setModelResponseFactory }) => {
        const root = await repository.checkout();
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root });
        const service = new WorkspaceSessionContinuationService({ store });
        const restarted = new WorkspaceSessionContinuationService({ store });
        try {
            await savePlan(root, "saved", "# Saved Plan\n", {
                planId: "saved-id",
                status: "ready_for_work",
                classification: "PLANNED_CHANGE",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                targetBranch: "main",
            });
            await git(root, ["add", "."]);
            await git(root, ["commit", "-m", "Saved Plan"]);
            let turns = 0;
            setModelResponseFactory(() => {
                turns++;
                throw new Error("Review must not run an Agent");
            });
            const params = { projectId: project.projectId, planId: "saved-id" };
            const progress: FixturePlanProgress = await (
                await ownerProjectPlanProgressApi({
                    req: new Request("http://workspace.local/progress"),
                    params,
                    state: { store, sessionContinuation: service },
                })
            ).json();
            assertEquals(progress.sessionHref, "");
            assertEquals(progress.canResume, true);
            assertStringIncludes(progress.planWorkflowUrl, "/plans/saved-id/workflow");
            const requestId = crypto.randomUUID();
            const open = async (sessionContinuation = service) => {
                const response = await ownerPlanContinuationApi({
                    req: new Request("http://workspace.local/workflow", {
                        method: "POST",
                        body: JSON.stringify({ requestId, action: "review_plan" }),
                    }),
                    params,
                    state: { store, sessionContinuation },
                });
                const body: WorkspacePlanReviewStarted = await response.json();
                assertEquals(response.status, 202, JSON.stringify(body));
                return body;
            };
            const [first, second] = await Promise.all([open(), open()]);
            assertEquals(first.operationId, second.operationId);
            assertEquals(first.reviewUrl, second.reviewUrl);
            assertEquals(turns, 0);
            const operation = service.getOperation(first.operationId);
            assertExists(operation.runwieldSessionId);
            await service.answerInteraction({
                projectId: project.projectId,
                operationId: first.operationId,
                interactionId: operation.liveInteraction.interactionId,
                requestId: crypto.randomUUID(),
                response: {
                    approved: true,
                    approvalAction: "later",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            for (let i = 0; i < 500 && service.getOperation(first.operationId).status === "running"; i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assertEquals(service.getOperation(first.operationId).status, "completed");
            assertEquals((await open(restarted)).operationId, first.operationId);
            assertEquals((await store.listProjectSessions(project.projectId, { catalog: false })).sessions.length, 1);
            assertEquals(turns, 0);
            assertEquals((await checkoutPlanDocuments.open(root).load("saved")).attrs.status, "ready_for_work");
        } finally {
            await service.runtime.closeAllSessions();
            service.close();
            await restarted.runtime.closeAllSessions();
            restarted.close();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});
