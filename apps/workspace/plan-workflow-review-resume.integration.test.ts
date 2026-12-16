import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openNativeFileLock } from "@runwield/resources/fs";
import { createHash } from "node:crypto";
import { mkdir, readFile as fsReadFile, rm as fsRm, stat as fsStat } from "node:fs/promises";
import type { FileSessionGeneration } from "@runwield/session-runtime/persistence";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import { test } from "node:test";
import { join } from "node:path";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { loadWorkspaceDetail } from "./server/plan-adapter.ts";
import { ownerProjectPlanProgressApi } from "./routes/owner-api.ts";
import { loadOwnerPlanProgress } from "./server/owner-plan-progress.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";

interface PlanReviewReference {
    planId: string;
    expectedRevision: string | null;
}
interface PlanReviewRequest extends Pick<RuntimeInteractionRequest, "prompt"> {
    planReview: PlanReviewReference;
}
type LiveInteraction = NonNullable<ReturnType<WorkspaceSessionContinuationService["getOperation"]>["liveInteraction"]>;
interface PlanReviewInteraction extends Omit<LiveInteraction, "request"> {
    request: PlanReviewRequest;
}
type OwnerStore = Parameters<typeof loadOwnerPlanProgress>[0];

/**
 * Wait for background review/execution work to publish its settled status.
 */
async function waitForOperationSettlement(service: WorkspaceSessionContinuationService, operationId: string) {
    const settled = Promise.withResolvers<void>();
    const unsubscribe = service.subscribeOperationChanges(operationId, (status) => {
        if (status !== "running" && status !== "accepted") settled.resolve();
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            settled.promise,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(new Error(`Operation ${operationId} did not settle`)), 60_000);
            }),
        ]);
        return service.getOperation(operationId);
    } finally {
        clearTimeout(timeout);
        unsubscribe();
    }
}

const repository = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n", "implementation.txt": "before\n" });

for (const resumeStatus of ["in_progress", "failed"]) {
    test(`saved Plan review preserves Later, starts Run, and resumes ${resumeStatus} in its worktree`, async () => {
        await withRuntimeCommandFixture(
            "workspace-saved-review-",
            async ({ setModelResponseFactory, setModelResponseFactories }) => {
                const root = await repository.checkout();
                const store = openOwnerCoordinationStore();
                const project = store.projects.register({ root });
                const runtime = createSessionRuntime({ sessionStore: store });
                const service = new WorkspaceSessionContinuationService({ store });
                try {
                    const savedProject = await projects.open(root);
                    const { plans } = openPlanStore(savedProject);
                    const saved = await plans.write({
                        name: "saved-plan",
                        body: "# Saved Plan\n\nImplement the requested change.\n",
                        initialSettings: {
                            workKind: "FEATURE",
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                            targetBranch: "main",
                        },
                    });
                    const writer = await plans.lock(saved.id, "saved plan fixture");
                    try {
                        await plans.approve(saved.id, approvalHash(saved.body), writer);
                        await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
                    } finally {
                        await plans.unlock(writer);
                    }
                    const { sessionId } = await runtime.createSession({ cwd: root });
                    const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                    assertExists(managed);
                    await runtime.closeAllSessionsWhenIdle();
                    let turns = 0;
                    setModelResponseFactory(() => {
                        turns++;
                        return fauxAssistantMessage(fauxText("I am implementing the approved saved Plan."));
                    });
                    for (const approvalAction of ["save", "run"]) {
                        const generation: FileSessionGeneration | null = store.inspectSessionActivation(
                            managed.runwieldSessionId,
                        ).generation;
                        assertExists(generation);
                        const requestId = crypto.randomUUID();
                        const open = async () => {
                            const response = await ownerSessionPlanWorkflowApi({
                                req: new Request("http://workspace.local", {
                                    method: "POST",
                                    body: JSON.stringify({
                                        action: "resume",
                                        requestId,
                                        planId: saved.id,
                                        expectedGeneration: generation!.generation,
                                    }),
                                }),
                                params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                                state: { store, sessionContinuation: service },
                            });
                            const result = await response.json();
                            assertEquals(response.status, 202, JSON.stringify(result));
                            return result;
                        };
                        const started = await open();
                        assertEquals(turns, 0);
                        assertStringIncludes(
                            started.reviewUrl,
                            `/plans/${saved.id}?session=${managed.runwieldSessionId}`,
                        );
                        assertEquals((await open()).reviewUrl, started.reviewUrl);
                        const interaction = service.getOperation(started.operationId).liveInteraction as
                            PlanReviewInteraction | undefined;
                        assertExists(interaction);
                        const plan = await plans.get(saved.id);
                        assertEquals(plan?.state.status, "ready_for_work");
                        assertEquals(interaction.request.planReview.planId, plan?.id);
                        assertExists(interaction.request.planReview.expectedRevision);
                        // A live review must not wait for board/catalog work elsewhere in the process.
                        const lockDirectory = join(savedProject.path, ".plan-store", "locks");
                        await mkdir(lockDirectory, { recursive: true });
                        const lock = openNativeFileLock(
                            join(lockDirectory, `${createHash("sha256").update("catalog").digest("hex")}.lock`),
                        );
                        await lock.lock(true);
                        let timeout: ReturnType<typeof setTimeout> | undefined;
                        try {
                            const detail = await Promise.race([
                                loadWorkspaceDetail(root, saved.id, { reviewOnly: true }),
                                new Promise<never>((_, reject) => {
                                    timeout = setTimeout(
                                        () => reject(new Error("Review waited for the board catalog")),
                                        2000,
                                    );
                                }),
                            ]);
                            assertStringIncludes(detail.markdown, "# Saved Plan");
                            assertEquals(detail.attrs.planId, saved.id);
                        } finally {
                            clearTimeout(timeout);
                            lock.close();
                        }

                        const review = await service.getLivePlanReview({
                            projectId: project.projectId,
                            operationId: started.operationId,
                            interactionId: interaction.interactionId,
                            runwieldSessionId: managed.runwieldSessionId,
                            planId: saved.id,
                        });
                        const documentRevision = review?.request.planReview?.documentRevision;
                        assertExists(documentRevision);
                        const decision = await service.answerInteraction({
                            projectId: project.projectId,
                            operationId: started.operationId,
                            interactionId: interaction.interactionId,
                            runwieldSessionId: managed.runwieldSessionId,
                            requestId: crypto.randomUUID(),
                            response: {
                                documentRevision,
                                approved: true,
                                approvalAction,
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                            },
                        });
                        assertEquals(decision.status, "accepted");
                        const finished = await waitForOperationSettlement(service, started.operationId);
                        assertEquals(finished.status, "completed", JSON.stringify(finished));
                        if (approvalAction === "save") {
                            assertEquals(turns, 0);
                            assertEquals((await plans.get(saved.id)).state.status, "ready_for_work");
                            const progressResponse = await ownerProjectPlanProgressApi({
                                req: new Request("http://workspace.local/api/progress"),
                                params: { projectId: project.projectId, planId: saved.id },
                                state: { store, sessionContinuation: service },
                            });
                            const progress = await progressResponse.json();
                            assertEquals(progressResponse.status, 200, JSON.stringify(progress));
                            assertStringIncludes(progress.sessionHref, managed.runwieldSessionId);
                            assertStringIncludes(progress.planWorkflowUrl, managed.runwieldSessionId);
                            assertEquals(progress.canResume, true);
                        } else {
                            assertEquals(turns, 1);
                            const segments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
                            assertEquals(segments.at(-1)?.kind, "execution");
                            assertStringIncludes(
                                await fsReadFile(segments.at(-1)!.transcriptPath, "utf8"),
                                "implementing the approved saved Plan",
                            );
                        }
                    }
                    const progress = await loadOwnerPlanProgress(store as OwnerStore, {
                        projectId: project.projectId,
                        planId: saved.id,
                        runwieldSessionId: managed.runwieldSessionId,
                    });
                    assertEquals(progress.plan.status, "in_progress");
                    if (resumeStatus === "failed") {
                        const failedWriter = await plans.lock(saved.id, "interrupted fixture", () =>
                            Promise.resolve(true),
                        );
                        try {
                            await plans.advance(failedWriter, { type: "set_status", status: "failed" });
                        } finally {
                            await plans.unlock(failedWriter);
                        }
                    }
                    const before = store.listSessionTranscriptSegments(managed.runwieldSessionId).at(-1);
                    const generation: FileSessionGeneration | null = store.inspectSessionActivation(
                        managed.runwieldSessionId,
                    ).generation;
                    setModelResponseFactories([
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("write", { path: "continued.txt", content: "continued" }),
                            ),
                        () => {
                            turns++;
                            return fauxAssistantMessage(
                                fauxToolCall("task_completed", { message: "Implemented the saved change." }),
                            );
                        },
                    ]);
                    const resumeRequestId = crypto.randomUUID();
                    const resume = () =>
                        ownerSessionPlanWorkflowApi({
                            req: new Request("http://workspace.local", {
                                method: "POST",
                                body: JSON.stringify({
                                    action: "resume",
                                    planId: saved.id,
                                    requestId: resumeRequestId,
                                    expectedGeneration: generation!.generation,
                                }),
                            }),
                            params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                            state: { store, sessionContinuation: service },
                        });
                    const resumed = await resume();
                    const result = await resumed.json();
                    assertEquals(resumed.status, 202, JSON.stringify(result));
                    assertExists(result.operationId);
                    // Git-backed resume and validation can exceed 10 seconds under CI load.
                    for (let i = 0; i < 3000; i++) {
                        const operation = service.getOperation(result.operationId);
                        if (operation.liveInteraction || operation.status !== "running") break;
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    const resumedOperation = service.getOperation(result.operationId);
                    assertEquals(resumedOperation.status, "running", JSON.stringify(resumedOperation));
                    assertEquals(
                        resumedOperation.liveInteraction?.request.type,
                        "text",
                        JSON.stringify(resumedOperation),
                    );
                    assertStringIncludes(
                        (resumedOperation.liveInteraction!.request.prompt as string).toLowerCase(),
                        "command",
                    );
                    const hosted = service.operations.get(result.operationId);
                    const workflow = service.runtime.getSessionSnapshot(
                        hosted!.runtimeSessionId!,
                    )!.activeExecutionWorkflow;
                    assertExists(workflow?.executionCwd);
                    assertEquals(await fsReadFile(`${workflow.executionCwd}/continued.txt`, "utf8"), "continued");
                    assertEquals(
                        await fsStat(`${root}/continued.txt`)
                            .then(() => true)
                            .catch(() => false),
                        false,
                    );
                    assertEquals((await plans.get(saved.id)).state.status, "implemented");
                    await service.cancelOperation({ operationId: result.operationId });
                    for (let i = 0; i < 500 && service.getOperation(result.operationId).status === "running"; i++) {
                        const stopped = service.getOperation(result.operationId);
                        if (stopped.liveInteraction?.request.type === "select") {
                            assertStringIncludes(stopped.liveInteraction.request.prompt as string, "stopped");
                            await service.answerInteraction({
                                projectId: project.projectId,
                                operationId: result.operationId,
                                interactionId: stopped.liveInteraction.interactionId,
                                runwieldSessionId: managed.runwieldSessionId,
                                requestId: crypto.randomUUID(),
                                response: "stop",
                            });
                        }
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    assertEquals(service.getOperation(result.operationId).status, "completed");
                    assertEquals(turns, 2);
                    const after = store.listSessionTranscriptSegments(managed.runwieldSessionId).at(-1);
                    assertEquals(after!.segmentId, before!.segmentId);
                    assertEquals(after!.transcriptCwd, before!.transcriptCwd);
                    const retried = await resume();
                    assertEquals(retried.status, 202);
                    assertEquals((await retried.json()).operationId, result.operationId);
                    assertEquals(turns, 2);
                    const staleReview = await ownerSessionPlanWorkflowApi({
                        req: new Request("http://workspace.local", {
                            method: "POST",
                            body: JSON.stringify({
                                action: "review_plan",
                                planId: saved.id,
                                requestId: crypto.randomUUID(),
                                expectedGeneration: store.inspectSessionActivation(managed.runwieldSessionId)
                                    .generation!.generation,
                            }),
                        }),
                        params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                        state: { store, sessionContinuation: service },
                    });
                    assertEquals(staleReview.status, 409);
                    assertStringIncludes((await staleReview.json()).error, "Plan review requires");
                    assertEquals(turns, 2);
                } finally {
                    await service.runtime.closeAllSessions();
                    await service.close();
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                    await fsRm(root, { recursive: true });
                }
            },
        );
    });
}
