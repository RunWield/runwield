import { git } from "../../test-support/git-test-fixture.ts";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { ownerSessionOptionsApi } from "./routes/owner-session-api.ts";
import {
    rename as fsRename,
    rm as fsRm,
    mkdir as fsMkdir,
    readFile as fsReadFile,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { manifestPath } from "@runwield/session-files";
import { fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";

interface CommandOptionsResponse {
    commands: { name: string; description: string }[];
}

test("Workspace opens the saved command checkout while an older execution keeps its own", async () => {
    await withRuntimeCommandFixture(
        "workspace-selected-checkout-commands-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await git(projectRoot, [
                "-c",
                "user.name=RunWield",
                "-c",
                "user.email=runwield@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "Start project",
            ]);
            const savedProject = await projects.open(projectRoot);
            const { plans } = openPlanStore(savedProject);
            const plan = await plans.write({
                name: "checkout-command-fixture",
                body: "# Checkout",
                initialSettings: { targetBranch: "main" },
            });
            await plans.approve(plan.id, approvalHash(plan.body));
            const checkout = await openCheckoutWorkflow({ cwd: projectRoot, planId: plan.id, planName: plan.name });
            const execution = await checkout.startOrResume();
            await execution.release();
            const attempt = await projectGit.worktree(savedProject, plan.id);
            assert(attempt);
            const planCheckout = attempt.path;
            const alternateCheckout = join(projectRoot, "..", "same-segment");
            const alternateRoot = join(alternateCheckout, "selected-directory");
            const rolloverRoot = join(projectRoot, "..", "rollover");
            await git(projectRoot, ["worktree", "add", "-b", "same-segment", alternateCheckout]);
            await git(projectRoot, ["worktree", "add", "-b", "rollover", rolloverRoot]);
            for (const [cwd, description] of [
                [projectRoot, "Primary checkout prompt"],
                [planCheckout, "Plan execution prompt"],
                [alternateRoot, "Same-segment checkout prompt"],
                [rolloverRoot, "Rollover checkout prompt"],
            ]) {
                const prompts = join(cwd, ".wld", "prompts");
                await fsMkdir(prompts, { recursive: true });
                await fsWriteFile(join(prompts, "checkout.md"), description);
            }
            await fsWriteFile(join(planCheckout, ".wld", "prompts", "execution-only.md"), "Only in the Plan worktree");
            for (const [cwd, body] of [
                [projectRoot, "Primary skill instructions"],
                [planCheckout, "Plan execution skill instructions"],
            ]) {
                const path = join(cwd, ".wld", "skills", "verify-checkout");
                await fsMkdir(path, { recursive: true });
                await fsWriteFile(
                    join(path, "SKILL.md"),
                    `---\nname: verify-checkout\ndescription: Check checkout scope\n---\n${body}`,
                );
            }
            const requests: string[] = [];
            const captureTurn = (context: TranscriptContext) => {
                requests.push(JSON.stringify(context.messages.filter(({ role }) => role === "user")));
                return fauxAssistantMessage(fauxText(`Checkout reply ${requests.length}`));
            };
            setModelResponseFactories(Array.from({ length: 5 }, () => captureTurn));
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                const project = store.projects.register({ root: projectRoot });
                const { sessionId } = await service.runtime.createSession({ cwd: projectRoot, agentName: "engineer" });
                const bootstrap = await service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Bootstrap this Session",
                });
                assertEquals(bootstrap.ok, true, JSON.stringify(bootstrap));
                const workflowAt = (cwd: string): Parameters<typeof service.runtime.setActiveExecutionWorkflow>[1] => ({
                    planName: "checkout-command-fixture",
                    executionCwd: cwd,
                    executionAgent: "engineer",
                    triageMeta: { classification: "QUICK_FIX" },
                });
                const workflow = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                    ...execution.state,
                    writer: undefined,
                });
                assertEquals(workflow.ok, true, JSON.stringify(workflow));
                const savedId = service.runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
                assert(savedId);
                const initialSegment = store.getCurrentSessionSegment(savedId);
                assert(initialSegment);
                assertEquals(initialSegment.transcriptCwd, projectRoot);

                const requestOptions = (savedSessionId?: string) => {
                    const url = new URL("http://owner.test/session-options");
                    if (savedSessionId) url.searchParams.set("session", savedSessionId);
                    return ownerSessionOptionsApi({
                        url,
                        params: { projectId: project.projectId },
                        state: { store, sessionContinuation: service },
                    });
                };
                const list = async (savedSessionId?: string) => {
                    const response = await requestOptions(savedSessionId);
                    const body = await response.text();
                    assertEquals(response.status, 200, body);
                    return (JSON.parse(body) as CommandOptionsResponse).commands;
                };
                const nativeCheckoutPrompt = async () =>
                    (await service.runtime.listSessionPromptTemplates(sessionId)).find(
                        ({ name }) => name === "checkout",
                    )?.description;
                const savedCheckoutPrompt = async () =>
                    (await list(savedId)).find(({ name }) => name === "checkout")?.description;
                const projectOptions = await list();
                assertEquals(
                    projectOptions.find(({ name }) => name === "checkout")?.description,
                    "Primary checkout prompt",
                );
                assertEquals(
                    projectOptions.some(({ name }) => name === "execution-only"),
                    false,
                );
                assertEquals(
                    (await list(savedId)).some(({ name }) => name === "execution-only"),
                    true,
                );
                assertEquals(await savedCheckoutPrompt(), "Plan execution prompt");
                assertEquals(await nativeCheckoutPrompt(), "Plan execution prompt");
                assertStringIncludes(
                    await service.runtime.expandSessionSkillCommand(sessionId, "verify-checkout"),
                    "Plan execution skill instructions",
                );

                const parked = join(projectRoot, "..", "plan-checkout-parked");
                const requireRefusedCheckout = async () => {
                    const response = await requestOptions(savedId);
                    assertEquals(response.status, 400);
                    assertStringIncludes(await response.text(), "checkout no longer belongs to this Project");
                    await assertRejects(
                        () => service.runtime.listSessionPromptTemplates(sessionId),
                        Error,
                        "The Session checkout no longer belongs to this Project.",
                    );
                };
                await fsRename(planCheckout, parked);
                try {
                    await fsMkdir(planCheckout, { recursive: true });
                    await git(planCheckout, ["init", "-b", "foreign"]);
                    await requireRefusedCheckout();
                } finally {
                    await fsRm(planCheckout, { recursive: true, force: true });
                    await fsRename(parked, planCheckout);
                }
                await git(projectRoot, ["worktree", "move", planCheckout, parked]);
                await git(parked, ["checkout", "--detach"]);
                await git(projectRoot, [
                    "worktree",
                    "add",
                    "-b",
                    "unregistered-replacement",
                    planCheckout,
                    attempt.branch,
                ]);
                try {
                    await requireRefusedCheckout();
                } finally {
                    await git(projectRoot, ["worktree", "remove", planCheckout]);
                    await git(parked, ["checkout", attempt.branch]);
                    await git(projectRoot, ["worktree", "move", parked, planCheckout]);
                }

                const changeSavedWorkflow = async <T>(
                    change: (runtime: ReturnType<typeof createSessionRuntime>, id: string) => Promise<T>,
                ): Promise<T> => {
                    const runtime = createSessionRuntime({ ownerProcessKind: "tui" });
                    try {
                        const saved = store.getSessionById(savedId);
                        assert(saved);
                        const adopted = runtime.adoptManagedSession({ session: saved });
                        return await change(runtime, adopted.sessionId);
                    } finally {
                        await runtime.closeAllSessions();
                    }
                };
                const submit = async (requestId: string, text: string, withImage = false) => {
                    const started = await service.startContinuation({
                        projectId: project.projectId,
                        runwieldSessionId: savedId,
                        requestId,
                        text,
                        ...(withImage && {
                            images: [
                                {
                                    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                                    mimeType: "image/png",
                                },
                            ],
                        }),
                    });
                    let operation = service.getOperation(started.operationId);
                    for (let attempt = 0; operation.status === "running" && attempt < 200; attempt++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        operation = service.getOperation(started.operationId);
                    }
                    assertEquals(operation.status, "completed", JSON.stringify(operation));
                    assertEquals(operation.runwieldSessionId, savedId);
                };

                const changed = await changeSavedWorkflow((runtime, id) =>
                    runtime.setActiveExecutionWorkflow(id, workflowAt(alternateRoot)),
                );
                assertEquals(changed.ok, true, JSON.stringify(changed));
                assertEquals(store.getCurrentSessionSegment(savedId)?.segmentId, initialSegment.segmentId);
                assertEquals(await savedCheckoutPrompt(), "Same-segment checkout prompt");
                assertEquals(await nativeCheckoutPrompt(), "Plan execution prompt");
                await submit("changed-checkout", "/checkout use the changed workflow");
                assertStringIncludes(requests.at(-1) || "", "Same-segment checkout prompt");

                const cleared = await changeSavedWorkflow((runtime, id) => runtime.clearActiveExecutionWorkflow(id));
                assertEquals(cleared.ok, true, JSON.stringify(cleared));
                assertEquals(store.getCurrentSessionSegment(savedId)?.segmentId, initialSegment.segmentId);
                assertEquals(await savedCheckoutPrompt(), "Primary checkout prompt");
                await submit("cleared-checkout", "/checkout use the cleared workflow");
                assertStringIncludes(requests.at(-1) || "", "Primary checkout prompt");

                await changeSavedWorkflow((runtime, id) =>
                    runtime.replaceSessionForExecutionFollowUp(id, workflowAt(rolloverRoot)),
                );
                const rolled = store.getCurrentSessionSegment(savedId);
                assert(rolled && rolled.segmentId !== initialSegment.segmentId);
                assertEquals(rolled.kind, "execution");
                assertEquals(rolled.transcriptCwd, rolloverRoot);
                assertEquals(await savedCheckoutPrompt(), "Rollover checkout prompt");
                await submit("use-rollover-checkout", "/checkout show selected context", true);
                const successorRequest = requests.at(-1) || "";
                assertStringIncludes(successorRequest, "Rollover checkout prompt");
                assertStringIncludes(successorRequest, "show selected context");
                assertStringIncludes(successorRequest, '"type":"image"');
                assert(!successorRequest.includes("Bootstrap this Session"));

                const retainedWorkflow = service.runtime.getRuntimeActiveExecutionWorkflow(sessionId);
                assertEquals(retainedWorkflow?.triageMeta.planId, plan.id);
                assertEquals(retainedWorkflow?.executionCwd, planCheckout);
                assertEquals(retainedWorkflow?.worktreeId, attempt.id);
                assertEquals(await nativeCheckoutPrompt(), "Plan execution prompt");
                const stale = await service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "/checkout continue the original workflow",
                });
                assertEquals(stale.ok, true, JSON.stringify(stale));
                const retainedRequest = requests.at(-1) || "";
                assertStringIncludes(retainedRequest, "Bootstrap this Session");
                assertStringIncludes(retainedRequest, "Plan execution prompt");
                assertStringIncludes(retainedRequest, "continue the original workflow");
                assert(!retainedRequest.includes("use the changed workflow"));
                assert(!retainedRequest.includes("use the cleared workflow"));
                assert(!retainedRequest.includes("show selected context"));
                assertEquals(requests.length, 5);
                assertEquals(store.getCurrentSessionSegment(savedId)?.segmentId, rolled.segmentId);
                const predecessorTranscript = await fsReadFile(initialSegment.transcriptPath, "utf8");
                const successorTranscript = await fsReadFile(rolled.transcriptPath, "utf8");
                assertStringIncludes(predecessorTranscript, "continue the original workflow");
                assert(!successorTranscript.includes("continue the original workflow"));
                assertStringIncludes(successorTranscript, "show selected context");

                const path = manifestPath(dirname(initialSegment.transcriptPath), savedId);
                const manifest = await fsReadFile(path, "utf8");
                const damaged = "unreadable Session manifest";
                await fsWriteFile(path, damaged);
                assertEquals((await requestOptions(savedId)).status, 400);
                assertEquals(await fsReadFile(path, "utf8"), damaged);
                await fsWriteFile(path, manifest);

                await git(projectRoot, ["worktree", "remove", "--force", rolloverRoot]);
                await fsMkdir(rolloverRoot, { recursive: true });
                await git(rolloverRoot, ["init", "-b", "main"]);
                const unavailable = await requestOptions(savedId);
                assertEquals(unavailable.status, 400);
                assertStringIncludes(await unavailable.text(), "checkout no longer belongs to this Project");
            } finally {
                await service.close();
                store.close();
            }
        },
    );
});
