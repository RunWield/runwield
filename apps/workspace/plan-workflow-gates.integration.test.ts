import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import type { OwnerPlanProgress } from "./server/owner-plan-progress.ts";
import type { WorkspacePlanReviewStarted } from "./server/session-continuation.ts";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createTestWorktreeAttempt } from "../../test-support/integration/project-runtime/testing/worktree-test-helpers.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";
import { ownerProjectPlanProgressApi } from "./routes/owner-api.ts";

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
            const worktreeRoot = await fsMkdtemp(join(tmpdir(), "workspace-gate-tree-"));
            const store = openOwnerCoordinationStore();
            const project = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                const epic = status === "ready_for_decomposition";
                const name = epic ? "epic-plan" : "review-plan";
                const planId = `${name}-id`;
                const body = `# ${name}\n\nImplement the requested change.\n`;
                await seedPlan(root, name, body, {
                    planId,
                    status,
                    classification: epic ? "PROJECT" : "PLANNED_CHANGE",
                    ...(epic ? {} : { executionAgent: "engineer" }),
                    targetBranch: "main",
                    humanReviewMode: "ask",
                });
                await seedPlan(root, "earlier-plan", "# Earlier Plan\n", {
                    planId: "earlier-plan-id",
                    status: "ready_for_work",
                    classification: "PLANNED_CHANGE",
                    executionAgent: "engineer",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "Plan"]);
                if (!epic) {
                    const baseline = await git(root, ["rev-parse", "HEAD^{tree}"]);
                    const tree = await createTestWorktreeAttempt({
                        projectRoot: root,
                        planName: name,
                        planId,
                        worktreeRoot,
                    });
                    await fsWriteFile(join(tree.path, "implementation.txt"), "implemented\n");
                    const plan = await checkoutPlanDocuments.open(tree.path).load(name);
                    await seedPlan(
                        tree.path,
                        name,
                        body,
                        {
                            ...plan.attrs,
                            executionMode: "worktree",
                            executionBaselineTree: baseline,
                            worktreeId: tree.id,
                            worktreePath: tree.path,
                            worktreeBranch: tree.branch,
                            worktreeBaseBranch: "main",
                        },
                        { expectedRevision: plan.revision },
                    );
                }
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "engineer" });
                await runtime.recordPlanAssociation(sessionId, {
                    planId: "earlier-plan-id",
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
                const generation = store.inspectSessionActivation(managed.runwieldSessionId).generation;
                const response = await ownerSessionPlanWorkflowApi({
                    req: new Request("http://workspace.local", {
                        method: "POST",
                        body: JSON.stringify({
                            action: "resume",
                            requestId: crypto.randomUUID(),
                            planId,
                            expectedGeneration: generation.generation,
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
                    const timeline = await service.timeline(managed.runwieldSessionId, {
                        projectId: project.projectId,
                    });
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
                                params: { projectId: project.projectId, planId: "earlier-plan-id" },
                                state: { store, sessionContinuation: service },
                            })
                        ).json();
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
                    await service.cancelOperation({ operationId: started.operationId });
                    const canceledReview = await interaction("select");
                    assertStringIncludes(canceledReview.request.prompt, "Approval is still pending");
                    await service.answerInteraction({
                        projectId: project.projectId,
                        operationId: started.operationId,
                        interactionId: canceledReview.interactionId,
                        requestId: crypto.randomUUID(),
                        response: { outcome: "selected", value: "stop" },
                    });
                    for (let i = 0; i < 500 && service.getOperation(started.operationId).status === "running"; i++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    assertEquals(service.getOperation(started.operationId).status, "completed");
                    assertEquals(turns, 0, "Canceling Code Review must not start a repair turn");
                }
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(worktreeRoot, { recursive: true });
                await fsRm(root, { recursive: true });
            }
        });
    });
}
