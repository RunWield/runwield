import { planTriage } from "@runwield/workflow/state";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";

type FixtureSettings = ReturnType<SettingsManager["getGlobalSettings"]>;
type ResumeResponse = Pick<ReturnType<WorkspaceSessionContinuationService["getOperation"]>, "operationId">;

const repository = defineCommittedGitFixture({
    ".gitignore": ".wld/internal/\n",
    "implementation.txt": "before\n",
});

test("Workspace Resume continues a paused validation repair in its existing worktree", async () => {
    await withRuntimeCommandFixture("deferred-validation-repair-", async (fixture) => {
        const { setModelResponseFactories, settingsPath } = fixture;
        const settings: FixtureSettings = JSON.parse(await fsReadFile(settingsPath, "utf8"));
        settings.retry = { enabled: false };
        await fsWriteFile(settingsPath, JSON.stringify(settings));
        const root = await repository.checkout();
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root });
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            const saved = await projects.open(root);
            const { plans } = openPlanStore(saved);
            const name = "interrupted-repair";
            const body = "# Interrupted repair\n\nImplement the requested change.\n";
            const plan = await plans.write({
                name,
                body,
                initialSettings: { executionAgent: "engineer", targetBranch: "main" },
            });
            await plans.approve(plan.id, approvalHash(plan.body));
            await workflowValidationCommand.save(root, "true");
            const workflow = await startActiveExecutionWorkflow({ project: saved, planId: plan.id });
            const { executionCwd, writer } = workflow;
            assertExists(writer);
            const ready = await (async () => {
                try {
                    await fsWriteFile(join(executionCwd, "implementation.txt"), "implemented\n");
                    await git(executionCwd, ["add", "implementation.txt"]);
                    await git(executionCwd, ["commit", "-m", "Implement the Plan"]);
                    const commit = await git(executionCwd, ["rev-parse", "HEAD"]);
                    return await plans.advance(writer, { type: "implement", commit });
                } finally {
                    await plans.unlock(writer);
                }
            })();
            const { sessionId: id } = await runtime.createSession({
                cwd: root,
                agentName: "router",
                deferPersistenceUntilFirstMessage: true,
            });
            assertEquals(runtime.getSessionSnapshot(id)?.managed, null);
            let repairs = 0;
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list" })),
                () =>
                    fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "implementation.txt" })),
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("review_complete", {
                            approved: false,
                            feedback: "The implementation is incomplete.",
                            findings: [
                                {
                                    title: "Missing guard",
                                    requirement: "Implement the requested change",
                                    evidence: "implementation.txt",
                                },
                            ],
                        }),
                    ),
                () => {
                    repairs++;
                    return fauxAssistantMessage(fauxText("Inspecting the missing guard."));
                },
            ]);
            const result = await runtime.runValidation(id, {
                planName: name,
                planContent: body,
                triageMeta: planTriage(ready),
            });
            assertEquals(repairs, 1, JSON.stringify(result));
            assertExists(result);
            assertEquals(result.kind, "paused");
            const managed = runtime.getSessionSnapshot(id)?.managed;
            assertExists(managed);
            const segments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
            assertEquals(
                segments.map((segment) => segment.kind),
                ["planning", "semantic_repair"],
            );
            assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
            await runtime.closeAllSessionsWhenIdle();
            const service = new WorkspaceSessionContinuationService({ store });
            const resume = service.runtime.runValidation.bind(service.runtime);
            let resumedResult: Awaited<ReturnType<typeof resume>>;
            service.runtime.runValidation = async (...args) => (resumedResult = await resume(...args));
            try {
                setModelResponseFactories([
                    (context) => {
                        repairs++;
                        assertStringIncludes(JSON.stringify(context.messages), "Missing guard");
                        return fauxAssistantMessage(fauxToolCall("read", { path: "implementation.txt" }));
                    },
                    (context) => {
                        const result = context.messages.findLast(({ role }) => role === "toolResult");
                        assertStringIncludes(JSON.stringify(result), "implemented");
                        return fauxAssistantMessage(fauxText("Continuing the interrupted repair."));
                    },
                ]);
                const session = store.getSessionById(managed.runwieldSessionId);
                assertExists(session);
                const generation = store.inspectSessionActivation(managed.runwieldSessionId).generation;
                assertExists(generation);
                const response = await ownerSessionPlanWorkflowApi({
                    req: new Request("http://workspace.local", {
                        method: "POST",
                        body: JSON.stringify({
                            action: "resume",
                            planId: plan.id,
                            expectedGeneration: generation.generation,
                        }),
                    }),
                    params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                    state: { store, sessionContinuation: service },
                });
                const payload: ResumeResponse = await response.json();
                assertEquals(response.status, 202, JSON.stringify(payload));
                assertExists(payload.operationId);
                const waitForSettlement = async (operationId: string) => {
                    const settled = Promise.withResolvers<void>();
                    const timeout = setTimeout(
                        () => settled.reject(new Error(JSON.stringify(service.getOperation(operationId)))),
                        60_000,
                    );
                    const unsubscribe = service.subscribeOperationChanges(operationId, (status) => {
                        if (status !== "running" && status !== "accepted") settled.resolve();
                    });
                    try {
                        await settled.promise;
                    } finally {
                        clearTimeout(timeout);
                        unsubscribe();
                    }
                    const operation = service.getOperation(operationId);
                    assertEquals(operation.status, "completed", JSON.stringify(operation));
                };
                await waitForSettlement(payload.operationId);
                assertEquals(resumedResult?.kind, "paused", JSON.stringify(resumedResult));
                assertStringIncludes(resumedResult.reason, "Continue the repair in this Session.");
                assertEquals(repairs, 1);
                const updated = store.inspectSessionActivation(managed.runwieldSessionId).generation;
                assertExists(updated);
                const continuation = await service.startContinuation({
                    text: "Continue the interrupted repair.",
                    projectId: project.projectId,
                    runwieldSessionId: managed.runwieldSessionId,
                    expectedGeneration: updated.generation,
                    requestId: crypto.randomUUID(),
                });
                assertExists(continuation.operationId);
                await waitForSettlement(continuation.operationId);
                assertEquals(repairs, 2);
                assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
                const resumedSegments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
                assertEquals(
                    resumedSegments.every((segment) => segment.kind !== "execution"),
                    true,
                );
                assertEquals(
                    resumedSegments.find(({ kind }) => kind === "semantic_repair")?.segmentId,
                    segments.find(({ kind }) => kind === "semantic_repair")?.segmentId,
                );
                assertStringIncludes(
                    await fsReadFile(resumedSegments.at(-1).transcriptPath, "utf8"),
                    "Continuing the interrupted repair.",
                );
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
            }
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});
