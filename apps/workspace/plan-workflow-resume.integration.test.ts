import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import {
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createTestWorktreeAttempt } from "../../test-support/integration/project-runtime/testing/worktree-test-helpers.ts";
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
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "deferred-repair-tree-"));
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root });
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            await withRetainedPlanFixture(root, async () => {
                const name = "interrupted-repair";
                const body = "# Interrupted repair\n\nImplement the requested change.\n";
                await seedPlan(root, name, body, {
                    planId: "interrupted-repair-plan",
                    classification: "PLANNED_CHANGE",
                    status: "validated_ci",
                    executionAgent: "engineer",
                    targetBranch: "main",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "Plan"]);
                const baseline = await git(root, ["rev-parse", "HEAD^{tree}"]);
                const tree = await createTestWorktreeAttempt({
                    projectRoot: root,
                    planName: name,
                    planId: "interrupted-repair-plan",
                    worktreeRoot,
                });
                await fsWriteFile(join(tree.path, "implementation.txt"), "implemented\n");
                const plan = await checkoutPlanDocuments.open(tree.path).load(name);
                assertExists(plan);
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
                const ready = await checkoutPlanDocuments.open(tree.path).load(name);
                assertExists(ready);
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
                        fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                        ),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: `docs/plans/${name}.md` }),
                        ),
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
                    triageMeta: { ...ready.attrs, revision: ready.revision },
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
                try {
                    setModelResponseFactories([
                        (context) => {
                            repairs++;
                            assertStringIncludes(JSON.stringify(context.messages), "Missing guard");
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
                                planId: "interrupted-repair-plan",
                                expectedGeneration: generation.generation,
                            }),
                        }),
                        params: { projectId: project.projectId, runwieldSessionId: managed.runwieldSessionId },
                        state: { store, sessionContinuation: service },
                    });
                    const payload: ResumeResponse = await response.json();
                    assertEquals(response.status, 202, JSON.stringify(payload));
                    assertExists(payload.operationId);
                    const settled = Promise.withResolvers<void>();
                    const timeout = setTimeout(
                        () => settled.reject(new Error(JSON.stringify(service.getOperation(payload.operationId)))),
                        60_000,
                    );
                    const unsubscribe = service.subscribeOperationChanges(payload.operationId, (status) => {
                        if (status !== "running" && status !== "accepted") settled.resolve();
                    });
                    try {
                        await settled.promise;
                    } finally {
                        clearTimeout(timeout);
                        unsubscribe();
                    }
                    assertEquals(
                        service.getOperation(payload.operationId).status,
                        "completed",
                        JSON.stringify(service.getOperation(payload.operationId)),
                    );
                    assertEquals(repairs, 2, JSON.stringify(payload));
                    assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
                    const resumedSegments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
                    assertEquals(
                        resumedSegments.every((segment) => segment.kind !== "execution"),
                        true,
                    );
                    assertEquals(resumedSegments.at(-1).transcriptCwd, await fsRealpath(tree.path));
                    assertStringIncludes(
                        await fsReadFile(resumedSegments.at(-1).transcriptPath, "utf8"),
                        "Continuing the interrupted repair.",
                    );
                } finally {
                    await service.runtime.closeAllSessions();
                    service.close();
                }
            });
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(worktreeRoot, { recursive: true });
            await fsRm(root, { recursive: true });
        }
    });
});
