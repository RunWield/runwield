import { rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { captureReviewCandidate } from "@runwield/projects";
import type { ValidationAttemptCheckpoint } from "@runwield/workflow/validation-attempt";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { test } from "node:test";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import type { OwnerPlanProgress } from "./server/owner-plan-progress.ts";
import type { WorkspacePlanReviewStarted } from "./server/session-continuation.ts";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";
import { ownerProjectPlanProgressApi } from "./routes/owner-api.ts";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";

type FixtureWorkflowStarted = Pick<WorkspacePlanReviewStarted, "operationId">;
type FixtureSelectRequest = Pick<RuntimeInteractionRequest, "prompt">;
type FixtureCodeReviewRequest = Required<Pick<RuntimeInteractionRequest, "reviewUrl">>;

interface FixtureInteractionRequests {
    select: FixtureSelectRequest;
    code_review: FixtureCodeReviewRequest;
}

interface FixtureLiveInteraction<Kind extends keyof FixtureInteractionRequests> {
    interactionId: string;
    request: FixtureInteractionRequests[Kind];
}

interface FixturePlanProgress extends OwnerPlanProgress {
    interactionHref: string;
}

const repository = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n", "implementation.txt": "before\n" });

for (const status of ["reviewed", "ready_for_decomposition"]) {
    test(`Workspace continuation routes ${status} to its interactive workflow`, async () => {
        await withRuntimeCommandFixture("workspace-gates-", async ({ setModelResponseFactory }) => {
            const root = await repository.checkout();
            const store = openOwnerCoordinationStore();
            const project = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                const epic = status === "ready_for_decomposition";
                const name = epic ? "epic-plan" : "review-plan";
                const saved = await projects.open(root);
                const { plans } = openPlanStore(saved);
                const body = `# ${name}\n\nImplement the requested change.\n`;
                const plan = await plans.write({
                    name,
                    type: epic ? "epic" : "change",
                    body,
                    settings: { executionAgent: "engineer", targetBranch: "main", humanReviewMode: "ask" },
                });
                const planId = plan.id;
                await plans.approve(planId, approvalHash(plan.body));
                const earlier = await plans.write({ name: "earlier-plan", body: "# Earlier Plan\n" });
                await plans.approve(earlier.id, approvalHash(earlier.body));
                if (epic) {
                    const writer = await plans.lock(planId, "Workspace gate setup");
                    try {
                        await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
                    } finally {
                        await plans.unlock(writer);
                    }
                } else {
                    const workflow = await startActiveExecutionWorkflow({ project: saved, planId });
                    const { executionCwd, writer } = workflow;
                    assertExists(writer);
                    try {
                        await fsWriteFile(join(executionCwd, "implementation.txt"), "implemented\n");
                        await git(executionCwd, ["add", "implementation.txt"]);
                        await git(executionCwd, ["commit", "-m", "Implement the Plan"]);
                        const commit = await git(executionCwd, ["rev-parse", "HEAD"]);
                        await plans.advance(writer, { type: "implement", commit });
                        const reviewed = await plans.advance(writer, { type: "set_status", status: "reviewed" });
                        const { tree, head, ancestor } = await captureReviewCandidate(executionCwd, {
                            baseRef: "refs/heads/main",
                            head: { kind: "worktree" },
                        });
                        const checkpoint: ValidationAttemptCheckpoint = {
                            version: 2,
                            attemptId: reviewed.state.executionId!,
                            approval: reviewed.state.approvedHash!,
                            generation: crypto.randomUUID(),
                            step: "offer",
                            state: "ready",
                            nextPhase: "delivery",
                            expectedStatus: "reviewed",
                            updatedAt: new Date().toISOString(),
                            rounds: 1,
                            tree,
                            head,
                            ancestor,
                            ledger: { items: [], sequence: 0 },
                            deliveryEvidence: [],
                        };
                        await plans.saveValidationCheckpoint(
                            writer,
                            JSON.stringify(checkpoint),
                            planRevision(reviewed),
                        );
                    } finally {
                        await plans.unlock(writer);
                    }
                }
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "engineer" });
                await runtime.recordPlanAssociation(sessionId, {
                    planId: earlier.id,
                    planName: "earlier-plan",
                    purpose: "planning",
                });
                const managed = runtime.getSessionSnapshot(sessionId).managed;
                await runtime.closeAllSessionsWhenIdle();
                let turns = 0;
                setModelResponseFactory(() => {
                    turns++;
                    return fauxAssistantMessage(fauxText("Preparing the Epic decomposition."));
                });
                const response = await ownerSessionPlanWorkflowApi({
                    req: new Request("http://workspace.local", {
                        method: "POST",
                        body: JSON.stringify({
                            action: "resume",
                            requestId: crypto.randomUUID(),
                            planId,
                        }),
                    }),
                    params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                    state: { store, sessionContinuation: service },
                });
                const started: FixtureWorkflowStarted = await response.json();
                assertEquals(response.status, 202, JSON.stringify(started));
                assertExists(started.operationId);
                if (epic) {
                    for (let i = 0; i < 500 && service.getOperation(started.operationId).status === "running"; i++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    const operation = service.getOperation(started.operationId);
                    assertEquals(operation.status, "completed", JSON.stringify(operation));
                    assertEquals(turns, 1);
                    const manifest = store.readSessionManifest(managed.runwieldSessionId, project.projectId);
                    assertExists(manifest);
                    const timeline = await projectAggregateTranscript({ cwd: root, ...manifest });
                    assertEquals(
                        timeline.events.some(
                            (event) => event.type === "system_status" && event.message === "Agent switched to Slicer",
                        ),
                        true,
                    );
                } else {
                    const interaction = async <Kind extends keyof FixtureInteractionRequests>(
                        type: Kind,
                    ): Promise<FixtureLiveInteraction<Kind>> => {
                        for (let i = 0; i < 500; i++) {
                            const operation = service.getOperation(started.operationId);
                            if (operation.liveInteraction?.request.type === type) return operation.liveInteraction;
                            if (operation.status !== "running") throw new Error(JSON.stringify(operation));
                            await new Promise((resolve) => setTimeout(resolve, 20));
                        }
                        throw new Error(`Waiting for ${type}`);
                    };
                    const question = await interaction("select");
                    assertStringIncludes(question.request.prompt.toLowerCase(), "review");
                    const progressResponse = await ownerProjectPlanProgressApi({
                        req: new Request(`http://workspace.local/progress?session=${managed.runwieldSessionId}`),
                        params: { projectId: project.projectId, planId },
                        state: { store, sessionContinuation: service },
                    });
                    const progress: FixturePlanProgress = await progressResponse.json();
                    assertEquals(progress.canResume, false, JSON.stringify(progress));
                    assertEquals(progress.canRun, false);
                    assertStringIncludes(progress.interactionHref, question.interactionId);
                    const otherProgress = async (): Promise<OwnerPlanProgress> =>
                        await (
                            await ownerProjectPlanProgressApi({
                                req: new Request(
                                    `http://workspace.local/progress?session=${managed.runwieldSessionId}`,
                                ),
                                params: { projectId: project.projectId, planId: earlier.id },
                                state: { store, sessionContinuation: service },
                            })
                        ).json();
                    assertEquals((await otherProgress()).canResume, true, "A different Plan can still be opened");
                    assertEquals(
                        (await otherProgress()).interactionHref,
                        "",
                        "Historical Plans do not own live questions",
                    );
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: question.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "selected", value: "open" },
                    });
                    const review = await interaction("code_review");
                    assertStringIncludes(review.request.reviewUrl, "/review/code?");
                    assertEquals(
                        (await otherProgress()).reviewHref,
                        "",
                        "Historical Plans do not own another Plan review",
                    );
                    assertEquals(turns, 0);
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: review.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "canceled" },
                    });
                    const retry = await interaction("select");
                    assertStringIncludes(retry.request.prompt, "Pick Retry");
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: retry.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "selected", value: "retry" },
                    });
                    const reopened = await interaction("code_review");
                    assertEquals(reopened.interactionId === review.interactionId, false);
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: reopened.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "canceled" },
                    });
                    const exit = await interaction("select");
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: exit.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "canceled" },
                    });
                    for (let i = 0; i < 500 && service.getOperation(started.operationId).status === "running"; i++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    assertEquals(service.getOperation(started.operationId).status, "completed");
                    assertEquals((await plans.get(planId)).state.status, "reviewed");
                    assertEquals(turns, 0, "Canceling Code Review must not start a repair turn");
                }
            } finally {
                await service.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(root, { recursive: true });
            }
        });
    });
}
