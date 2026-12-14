import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    recordPlanEvent,
    holdPlanFixtureCatalogLock,
} from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import type { FileSessionGeneration } from "@runwield/session-runtime/persistence";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import { readFile as fsReadFile, rm as fsRm, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { spawnNativeProcess } from "@runwield/resources/process";
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";
import { startWorkspaceServer } from "./server.ts";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";

import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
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

for (const variant of [
    { shape: "individual", approvalAction: "later" },
    { shape: "individual", approvalAction: "run" },
    { shape: "Sequence", approvalAction: "run" },
] as const) {
    test(`Workspace startup finishes ${variant.shape} ${variant.approvalAction} after the accepting process is killed`, async () => {
        await withRuntimeCommandFixture(
            "workspace-approved-review-restart-",
            async ({ homeDir, setModelResponseFactory }) => {
                const root = await repository.checkout();
                const store = openOwnerCoordinationStore();
                const project = store.projects.register({ root });
                const runtime = createSessionRuntime({ sessionStore: store });
                const planName = "review";
                const planId = "restart-review-plan";
                const childName = "review/first";
                const imageBase64 =
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
                const feedback = "Use the annotated deployment evidence.";
                const imagePath = variant.shape === "individual" ? join(homeDir, "deployment-evidence.png") : undefined;
                const executionFields = {
                    classification: "PLANNED_CHANGE",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    targetBranch: "main",
                } as const;
                try {
                    await seedPlan(root, planName, "# Review\n\nApproved after review.\n", {
                        planId,
                        status: "draft",
                        ...(variant.shape === "Sequence"
                            ? { classification: "PROJECT", type: "sequence" }
                            : executionFields),
                    });
                    if (variant.shape === "Sequence") {
                        await seedPlan(root, childName, "# First child\n\nImplement the change.\n", {
                            ...executionFields,
                            planId: "restart-review-first",
                            parentPlan: planName,
                            status: "draft",
                            order: 1,
                        });
                    }
                    const created = await runtime.createSession({ cwd: root });
                    const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                    assert(managed);
                    await runtime.closeAllSessionsWhenIdle();
                    const { runwieldSessionId } = managed;
                    const generation = store.inspectSessionActivation(runwieldSessionId).generation;
                    assert(generation);
                    const proof = store.acquireSessionActivation({
                        runwieldSessionId,
                        projectId: project.projectId,
                        ownerInstanceId: "initial-review",
                        ownerProcessKind: "test",
                        expectedGeneration: generation.generation,
                        expectedCurrentSegmentId: generation.currentSegmentId,
                    });
                    store.recordLastPlanReview(proof, {
                        planId,
                        planName,
                        planningAgentName: variant.shape === "Sequence" ? "architect" : "planner",
                    });
                    store.releaseUnchangedActivation(proof);
                    if (imagePath) await fsWriteFile(imagePath, Buffer.from(imageBase64, "base64"));
                    const reference = { projectId: project.projectId, runwieldSessionId };
                    const script = `
                    import { writeSync } from "node:fs";
                    import { openOwnerCoordinationStore } from ${JSON.stringify(new URL("../../packages/owner-coordination/index.ts", import.meta.url).href)};
                    import { WorkspaceSessionContinuationService } from ${JSON.stringify(new URL("./server/session-continuation.ts", import.meta.url).href)};
                    const store = openOwnerCoordinationStore();
                    const service = new WorkspaceSessionContinuationService({ store });
                    const reference = ${JSON.stringify(reference)};
                    const opened = await service.startPlanReview({
                        ...reference, requestId: "review-before-crash", expectedGeneration: ${generation.generation},
                    });
                    const operationId = opened.operationId;
                    let live;
                    for (let attempt = 0; attempt < 300; attempt++) {
                        live = service.getOperation(operationId);
                        if (live.liveInteraction?.request.planReview) break;
                        if (live.status === "failed") throw new Error(live.error);
                        await new Promise(resolve => setTimeout(resolve, 20));
                    }
                    const interactionId = live?.liveInteraction?.interactionId;
                    if (!interactionId) throw new Error("Workspace did not open a review.");
                    const address = { ...reference, operationId, interactionId };
                    const page = await service.getLivePlanReview({ ...address, planId: ${JSON.stringify(planId)} });
                    const review = page?.request.planReview;
                    if (!review?.documentRevision) throw new Error("Workspace did not display a revision.");
                    // Stop at the existing adapter boundary after the real Plan receipt commits.
                    service.operations.get(operationId).answer.resolve = () => {
                        writeSync(1, "Stopped before Session delivery");
                        process.kill(process.pid, "SIGKILL");
                    };
                    await service.answerInteraction({
                        ...address, requestId: "approval-before-crash", requirePlanDocumentRevision: true,
                        response: {
                            approved: true,
                            approvalAction: ${JSON.stringify(variant.approvalAction)},
                            documentRevision: review.documentRevision,
                            ${imagePath ? `feedback: ${JSON.stringify(feedback)}, annotations: [{ images: [{ path: ${JSON.stringify(imagePath)}, name: "deployment evidence" }] }],` : ""}
                            ...(review.sequenceDocuments
                                ? { documents: review.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })) }
                                : { executionAgent: "engineer", collaborationRecommendation: "autonomous" }),
                        },
                    });
                    throw new Error("The Workspace process did not stop before Session delivery.");
                `;
                    const child = spawnNativeProcess(process.execPath, {
                        args: runtimeSourceArgs([
                            "eval",
                            "--config",
                            fileURLToPath(new URL("../../deno.json", import.meta.url)),
                            script,
                        ]),
                        cwd: root,
                        stdin: "null",
                        stdout: "piped",
                        stderr: "piped",
                    });
                    const output = await collectProcessOutput(child);
                    assert.equal(output.success, false);
                    assert.match(
                        new TextDecoder().decode(output.stdout),
                        /Stopped before Session delivery/,
                        new TextDecoder().decode(output.stderr),
                    );
                    if (imagePath) await fsRm(imagePath);
                    const beforeRestart = store.getLastPlanReview(runwieldSessionId, project.projectId);
                    assert(beforeRestart?.submission && beforeRestart.workspaceSubmission);
                    assert.equal(beforeRestart.handledOperationId, undefined);
                    assert.equal(
                        (await checkoutPlanDocuments.open(root).load(planName))?.attrs.status,
                        variant.shape === "Sequence" ? "ready_for_work" : "approved",
                    );
                    assert.equal(
                        store.listSessionTranscriptSegments(runwieldSessionId).some(({ kind }) => kind === "execution"),
                        false,
                    );

                    if (imagePath) {
                        const saved = sessionImageAttachments.readPlanReview(beforeRestart.approvalImages, {
                            runwieldSessionId,
                            store,
                        });
                        assert.deepEqual(saved, [
                            { name: "deployment evidence", mimeType: "image/png", base64: imageBase64 },
                        ]);
                    }
                    if (variant.approvalAction === "later") {
                        // A Workspace receipt can survive a previous recovery attempt without a Session handoff.
                        const { submission } = beforeRestart;
                        const previousAttempt = store.createOrGetOperationReceipt({
                            projectId: project.projectId,
                            runwieldSessionId,
                            deviceId: null,
                            requestId: `recover-plan-review-${submission.operationId}`,
                            requestHash: createHash("sha256").update(JSON.stringify(submission)).digest("hex"),
                            expectedGeneration: null,
                            kind: "plan_action",
                        });
                        assert(previousAttempt);
                        store.updateOperationReceipt(previousAttempt.operationId, { status: "completed" });
                    }
                    let turns = 0;
                    let executionInput = "";
                    setModelResponseFactory((context) => {
                        turns++;
                        executionInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("Execution recovered from the accepted approval."));
                    });
                    const daemon = startWorkspaceServer({
                        mode: "owner",
                        store,
                        host: "127.0.0.1",
                        port: 0,
                        publicOrigin: "http://127.0.0.1:8787",
                    });
                    try {
                        const deadline = Date.now() + 20_000;
                        while (Date.now() < deadline) {
                            const review = store.getLastPlanReview(runwieldSessionId, project.projectId);
                            if (
                                review?.handledOperationId === beforeRestart.submission.operationId &&
                                store.inspectSessionActivation(runwieldSessionId).activation?.state === "idle" &&
                                (variant.approvalAction === "later" || turns > 0)
                            )
                                break;
                            await delay(25);
                        }
                        const completed = store.getLastPlanReview(runwieldSessionId, project.projectId);
                        assert.equal(completed?.handledOperationId, beforeRestart.submission.operationId);
                        assert.equal(turns, variant.approvalAction === "run" ? 1 : 0);
                        const executionSegments = store
                            .listSessionTranscriptSegments(runwieldSessionId)
                            .filter(({ kind }) => kind === "execution");
                        assert.equal(executionSegments.length, variant.approvalAction === "run" ? 1 : 0);
                        if (imagePath && variant.approvalAction === "run") {
                            const transcript = await fsReadFile(executionSegments[0].transcriptPath, "utf8");
                            const handoff = transcript.split("\n").find((line) => line.includes('"imageSegmentId"'));
                            assert(handoff, "Execution handoff must bind the original image segment");
                            assert(handoff.includes(beforeRestart.approvalImages!.segmentId));
                            assert(handoff.includes(beforeRestart.submission.operationId));
                            assert(!handoff.includes(imageBase64), "Execution handoff must carry references");
                            assert(
                                executionInput.includes(feedback),
                                "Engineer input must retain the approved feedback",
                            );
                            assert(
                                executionInput.includes(imageBase64),
                                "Engineer input must include the original image bytes",
                            );
                        }
                        const resultingPlan = await checkoutPlanDocuments
                            .open(root)
                            .load(variant.shape === "Sequence" ? childName : planName);
                        assert.equal(
                            resultingPlan?.attrs.status,
                            variant.approvalAction === "run" ? "in_progress" : "ready_for_work",
                        );
                    } finally {
                        await daemon.shutdown();
                    }
                    const reconnected = new WorkspaceSessionContinuationService({ store });
                    try {
                        const live = await reconnected.liveSession(project.projectId, runwieldSessionId);
                        assert.equal(live.operation, null);
                        assert.equal(turns, variant.approvalAction === "run" ? 1 : 0);
                    } finally {
                        await reconnected.close();
                    }
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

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
                    await seedPlan(root, "saved-plan", "# Saved Plan\n\nImplement the requested change.\n", {
                        planId: "saved-plan-id",
                        classification: "PLANNED_CHANGE",
                        workKind: "FEATURE",
                        status: "ready_for_work",
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                        targetBranch: "main",
                    });
                    await git(root, ["add", "."]);
                    await git(root, ["commit", "-m", "Saved plan"]);
                    const { sessionId } = await runtime.createSession({ cwd: root });
                    const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                    assertExists(managed);
                    await runtime.closeAllSessionsWhenIdle();
                    let turns = 0;
                    setModelResponseFactory(() => {
                        turns++;
                        return fauxAssistantMessage(fauxText("I am implementing the approved saved Plan."));
                    });
                    for (const approvalAction of ["later", "run"]) {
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
                                        planId: "saved-plan-id",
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
                            `/plans/saved-plan-id?session=${managed.runwieldSessionId}`,
                        );
                        assertEquals((await open()).reviewUrl, started.reviewUrl);
                        const interaction = service.getOperation(started.operationId).liveInteraction as
                            PlanReviewInteraction | undefined;
                        assertExists(interaction);
                        const plan = await checkoutPlanDocuments.open(root).load("saved-plan");
                        assertEquals(plan?.attrs.status, "ready_for_work");
                        assertEquals(interaction.request.planReview.planId, plan?.attrs.planId);
                        assertExists(interaction.request.planReview.expectedRevision);
                        // A live review must not wait for board/catalog work elsewhere in the process.
                        const locked = Promise.withResolvers<void>();
                        const release = Promise.withResolvers<void>();
                        const holdCatalog = holdPlanFixtureCatalogLock(root, async () => {
                            locked.resolve();
                            await release.promise;
                        });
                        await locked.promise;
                        let timeout: ReturnType<typeof setTimeout> | undefined;
                        try {
                            const detail = await Promise.race([
                                loadWorkspaceDetail(root, "saved-plan-id", { reviewOnly: true }),
                                new Promise<never>((_, reject) => {
                                    timeout = setTimeout(
                                        () => reject(new Error("Review waited for the board catalog")),
                                        2000,
                                    );
                                }),
                            ]);
                            assertStringIncludes(detail.markdown, "# Saved Plan");
                            assertEquals(detail.attrs.planId, "saved-plan-id");
                        } finally {
                            clearTimeout(timeout);
                            release.resolve();
                            await holdCatalog;
                        }

                        const review = await service.getLivePlanReview({
                            projectId: project.projectId,
                            operationId: started.operationId,
                            interactionId: interaction.interactionId,
                            runwieldSessionId: managed.runwieldSessionId,
                            planId: "saved-plan-id",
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
                        if (approvalAction === "later") {
                            assertEquals(turns, 0);
                            assertEquals(
                                (await checkoutPlanDocuments.open(root).load("saved-plan"))?.attrs.status,
                                "ready_for_work",
                            );
                            const progressResponse = await ownerProjectPlanProgressApi({
                                req: new Request("http://workspace.local/api/progress"),
                                params: { projectId: project.projectId, planId: "saved-plan-id" },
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
                        planId: "saved-plan-id",
                        runwieldSessionId: managed.runwieldSessionId,
                    });
                    assertEquals(progress.plan.status, "in_progress");
                    if (resumeStatus === "failed") {
                        const location = await checkoutPlanLocations.resolve(root, "saved-plan");
                        await recordPlanEvent({
                            cwd: location.documentRoot,
                            planName: "saved-plan",
                            event: "execution_failed",
                            currentStatus: "in_progress",
                            details: { triageMeta: location.plan!.attrs },
                        });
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
                                    planId: "saved-plan-id",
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
                    assertEquals(
                        (await checkoutPlanDocuments.open(workflow.executionCwd).load("saved-plan"))!.attrs.status,
                        "implemented",
                    );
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
                                planId: "saved-plan-id",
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
