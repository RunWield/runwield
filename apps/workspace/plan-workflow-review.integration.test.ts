import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { spawnNativeProcess } from "@runwield/resources/process";
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";

import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";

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
    { shape: "individual", action: "save" },
    { shape: "individual", action: "run" },
    { shape: "Sequence", action: "run" },
] as const) {
    test(`Workspace restores ${variant.shape} ${variant.action} after the committing process stops`, async () => {
        await withRuntimeCommandFixture("workspace-review-restart-", async ({ setModelResponseFactory }) => {
            const root = await repository.checkout();
            const store = openOwnerCoordinationStore();
            const registered = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const workspace = new WorkspaceSessionContinuationService({ store });
            try {
                const { plans } = openPlanStore(await projects.open(root));
                const seq = variant.shape === "Sequence";
                const plan = await plans.write({
                    name: "review",
                    type: seq ? "sequence" : "change",
                    body: "# Review\n\nApproved after review.\n",
                    initialSettings: { executionAgent: "engineer", targetBranch: "main" },
                });
                const selected = seq
                    ? await plans.write({
                          name: "first",
                          parentId: plan.id,
                          body: "# First child\n\nImplement the change.\n",
                          initialSettings: { executionAgent: "engineer", targetBranch: "main" },
                      })
                    : plan;
                await plans.approve(plan.id, approvalHash(plan.body));
                if (seq) await plans.approve(selected.id, approvalHash(selected.body));
                const created = await runtime.createSession({ cwd: root });
                const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                assert(managed);
                await runtime.closeAllSessionsWhenIdle();
                const { runwieldSessionId } = managed;
                const generation = store.inspectSessionActivation(runwieldSessionId).generation;
                assert(generation);
                const reference = { projectId: registered.projectId, runwieldSessionId };
                const image =
                    variant.shape === "individual" && variant.action === "run"
                        ? join(root, "review-image.png")
                        : undefined;
                const imageBytes =
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
                if (image) await fsWriteFile(image, Buffer.from(imageBytes, "base64"));
                const script = `
                    import { writeSync } from "node:fs";
                    import { openOwnerCoordinationStore } from ${JSON.stringify(new URL("../../packages/owner-coordination/index.ts", import.meta.url).href)};
                    import { WorkspaceSessionContinuationService } from ${JSON.stringify(new URL("./server/session-continuation.ts", import.meta.url).href)};
                    const store = openOwnerCoordinationStore();
                    const service = new WorkspaceSessionContinuationService({ store });
                    const reference = ${JSON.stringify(reference)};
                    const action = ${JSON.stringify(variant.action)};
                    const image = ${JSON.stringify(image)};
                    const opened = await service.startPlanWorkflowHandoff({
                        ...reference,
                        requestId: "approval-restart-fixture",
                        action: "review_plan",
                        planName: ${JSON.stringify(plan.name)},
                        planContent: ${JSON.stringify(plan.body)},
                        triageMeta: { status: "approved", planId: ${JSON.stringify(plan.id)} },
                        expectedGeneration: ${generation.generation},
                    });
                    function stop() {
                        writeSync(1, "Stopped after durable review state");
                        process.kill(process.pid, "SIGKILL");
                    }
                    if (action === "run") {
                        const commit = store.commitLocalSegmentRollover;
                        store.commitLocalSegmentRollover = async (proof, options) => {
                            const result = await commit(proof, options);
                            if (options.successor.kind === "execution") stop();
                            return result;
                        };
                    } else {
                        const update = store.updateOperationReceipt;
                        store.updateOperationReceipt = (operationId, updates) => {
                            const result = update(operationId, updates);
                            if (operationId === opened.operationId && updates.status === "completed") stop();
                            return result;
                        };
                    }
                    const interactionId = service.getOperation(opened.operationId).liveInteraction?.interactionId;
                    if (!interactionId) throw new Error("Workspace did not open a review.");
                    const address = { ...reference, operationId: opened.operationId, interactionId };
                    const page = await service.getLivePlanReview({ ...address, planId: ${JSON.stringify(plan.id)} });
                    const review = page?.request.planReview;
                    if (!review?.documentRevision) throw new Error("Workspace did not display a revision.");
                    await service.answerInteraction({
                        ...address, requestId: "approval-before-crash", requirePlanDocumentRevision: true,
                        response: {
                            approved: true,
                            approvalAction: action,
                            documentRevision: review.documentRevision,
                            feedback: "Use the annotated deployment evidence.",
                            ...(image ? { annotations: [{ images: [{ path: "review-image.png", name: "deployment evidence" }] }] } : {}),
                            ...(review.sequenceDocuments
                                ? { documents: review.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })) }
                                : {}),
                        },
                    });
                    for (;;) await new Promise(resolve => setTimeout(resolve, 25));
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
                let output;
                try {
                    const collecting = collectProcessOutput(child);
                    output = await Promise.race([collecting, delay(12000, null, { ref: false })]);
                    assert(output, "Fixture did not reach its committed approval or handoff");
                } finally {
                    if (!output) child.kill("SIGKILL");
                }
                assertEquals(output.success, false);
                assert.match(
                    new TextDecoder().decode(output.stdout),
                    /Stopped after durable review state/,
                    new TextDecoder().decode(output.stderr),
                );
                if (image) await fsRm(image);
                const afterCrash = store.inspectSessionActivation(runwieldSessionId).generation;
                assert(afterCrash);
                const review = store.getLastPlanReview(runwieldSessionId, registered.projectId);
                assert(review?.submission);
                const executionSegments = () =>
                    store.listSessionTranscriptSegments(runwieldSessionId).filter(({ kind }) => kind === "execution");
                assertEquals(executionSegments().length, variant.action === "run" ? 1 : 0);
                assertEquals(
                    (await plans.get(selected.id)).state.status,
                    variant.action === "run" ? "in_progress" : "approved",
                );

                let turns = 0;
                let executionInput = "";
                setModelResponseFactory(({ messages }) => {
                    turns++;
                    executionInput = JSON.stringify(messages);
                    return fauxAssistantMessage(fauxText("Execution recovered from the accepted approval."));
                });
                if (variant.action === "save") {
                    const replay = await workspace.startPlanWorkflowHandoff({
                        ...reference,
                        requestId: "approval-restart-fixture",
                        action: "review_plan",
                        planName: plan.name,
                        planContent: plan.body,
                        triageMeta: { status: "approved", planId: plan.id },
                        expectedGeneration: generation.generation,
                    });
                    assertEquals(replay.status, "completed");
                    assertEquals(turns, 0);
                    assertEquals(executionSegments().length, 0);
                    return;
                }
                const opened = await workspace.startPlanReview({
                    ...reference,
                    expectedGeneration: afterCrash.generation,
                    requestId: "review-after-crash",
                });
                assertExists(opened.operationId);
                for (let attempt = 0; attempt < 500; attempt++) {
                    const operation = workspace.getOperation(opened.operationId);
                    const interaction = operation.liveInteraction;
                    if (interaction?.request.type === "select") {
                        await workspace.answerInteraction({
                            ...reference,
                            operationId: opened.operationId,
                            interactionId: interaction.interactionId,
                            requestId: "recover-plan-writer",
                            response: { outcome: "selected", value: "proceed" },
                        });
                    }
                    if (operation.status !== "running") break;
                    await delay(20);
                }
                await waitForOperationSettlement(workspace, opened.operationId);
                assertEquals(turns, 1, JSON.stringify(workspace.getOperation(opened.operationId)));
                const completed = store.getLastPlanReview(runwieldSessionId, registered.projectId);
                assertEquals(completed?.handledOperationId, review.submission.operationId);
                assertStringIncludes(executionInput, "Use the annotated deployment evidence.");
                if (image) assertStringIncludes(executionInput, imageBytes);
                assertEquals(executionSegments().length, 1);
            } finally {
                for (const [operationId, operation] of workspace.operations) {
                    if (operation.status === "running") await workspace.cancelOperation({ operationId });
                }
                await workspace.runtime.closeAllSessions();
                await workspace.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(root, { recursive: true, force: true });
            }
        });
    });
}
