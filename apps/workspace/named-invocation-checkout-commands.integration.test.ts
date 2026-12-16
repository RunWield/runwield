import { projectGit, projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { manifestPath } from "@runwield/session-files";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { git } from "../../test-support/git-test-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionOptionsApi } from "./routes/owner-session-api.ts";

interface CommandOptionsResponse {
    commands: { name: string; description: string }[];
}

test("Workspace lists and invokes the active execution checkout's commands", async () => {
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
            const executionRoot = join(projectRoot, "..", "execution");
            const saved = await projects.open(projectRoot);
            const { plans } = openPlanStore(saved);
            const heldPlan = await plans.write({ name: "checkout-command-fixture", body: "# Command catalog" });
            const heldPlanId = heldPlan.id;
            const heldAttempt = await projectGit.prepareWorktree(saved, heldPlanId, "main");
            const heldCheckout = heldAttempt.path;
            const alternateCheckout = join(projectRoot, "..", "same-segment");
            const alternateRoot = join(alternateCheckout, "selected-directory");
            const rolloverRoot = join(projectRoot, "..", "rollover");
            await git(projectRoot, ["worktree", "add", "-b", "execution", executionRoot]);
            await git(projectRoot, ["worktree", "add", "-b", "same-segment", alternateCheckout]);
            await git(projectRoot, ["worktree", "add", "-b", "rollover", rolloverRoot]);
            for (const [cwd, description] of [
                [projectRoot, "Primary checkout prompt"],
                [executionRoot, "Execution checkout prompt"],
                [heldCheckout, "Uncheckpointed execution prompt"],
                [alternateRoot, "Same-segment checkout prompt"],
                [rolloverRoot, "Committed rollover prompt"],
            ]) {
                await fsMkdir(join(cwd, ".wld", "prompts"), { recursive: true });
                await fsWriteFile(
                    join(cwd, ".wld", "prompts", "checkout.md"),
                    `---\nagent: engineer\n---\n${description}`,
                );
            }
            await fsWriteFile(
                join(executionRoot, ".wld", "prompts", "execution-only.md"),
                "Only in the execution checkout",
            );
            for (const [cwd, body] of [
                [projectRoot, "Primary skill instructions"],
                [executionRoot, "Prior execution skill instructions"],
                [heldCheckout, "Held execution skill instructions"],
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
                requests.push(JSON.stringify(context.messages.findLast(({ role }) => role === "user")));
                return fauxAssistantMessage(fauxText("done"));
            };
            setModelResponseFactories([
                captureTurn,
                () => fauxAssistantMessage(fauxToolCall("hold_catalog_writer", {})),
                captureTurn,
                captureTurn,
                captureTurn,
                captureTurn,
            ]);
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const externalStore = openOwnerCoordinationStore();
            const external = new WorkspaceSessionContinuationService({ store: externalStore });
            try {
                const project = store.projects.register({ root: projectRoot });
                const { sessionId } = await service.runtime.createSession({ cwd: projectRoot, agentName: "engineer" });
                await service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Bootstrap this Session",
                    initialImages: [],
                });
                const workflow = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                    planName: "checkout-command-fixture",
                    executionCwd: executionRoot,
                    executionAgent: "engineer",
                    triageMeta: { classification: "QUICK_FIX" },
                });
                assertEquals(workflow.ok, true);
                const session = service.runtime.getSessionSnapshot(sessionId)?.managed;
                assert(session?.runwieldSessionId && session.generation !== null);
                const initialSegment = store.getCurrentSessionSegment(session.runwieldSessionId);
                assert(initialSegment);
                const requestOptions = (sessionId?: string, fromExternal = false) => {
                    const url = new URL("http://owner.test/session-options");
                    if (sessionId) url.searchParams.set("session", sessionId);
                    return ownerSessionOptionsApi({
                        url,
                        params: { projectId: project.projectId },
                        state: fromExternal
                            ? { store: externalStore, sessionContinuation: external }
                            : { store, sessionContinuation: service },
                    });
                };
                const list = async (sessionId?: string, fromExternal = false) => {
                    const response = await requestOptions(sessionId, fromExternal);
                    assertEquals(response.status, 200);
                    return ((await response.json()) as CommandOptionsResponse).commands;
                };
                const projectOptions = await list();
                assertEquals(
                    projectOptions.find(({ name }) => name === "checkout")?.description,
                    "Primary checkout prompt",
                );
                assertEquals(
                    projectOptions.some(({ name }) => name === "execution-only"),
                    false,
                );
                const nativeOptions = await service.runtime.listSessionPromptTemplates(sessionId);
                assertEquals(
                    nativeOptions.find(({ name }) => name === "checkout")?.description,
                    "Execution checkout prompt",
                );
                const options = await list(session.runwieldSessionId);
                assertEquals(options.find(({ name }) => name === "checkout")?.description, "Execution checkout prompt");
                assertEquals(
                    options.some(({ name }) => name === "execution-only"),
                    true,
                );
                const committedBeforeTool = store.readSessionManifest(
                    session.runwieldSessionId,
                    project.projectId,
                )?.generation;
                assert(committedBeforeTool);
                const toolStarted = Promise.withResolvers<void>();
                const releaseTool = Promise.withResolvers<void>();
                const moveDuringRead = Promise.withResolvers<boolean>();
                const movedDuringRead = Promise.withResolvers<void>();
                const held = service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Hold this native Session writer",
                    agentName: "engineer",
                    customTools: [
                        {
                            name: "hold_catalog_writer",
                            label: "Hold writer",
                            description: "Wait for the fixture to inspect the writer's selected checkout.",
                            parameters: Type.Object({}),
                            async execute() {
                                const changed = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                                    planName: "checkout-command-fixture",
                                    executionCwd: heldCheckout,
                                    executionAgent: "engineer",
                                    worktreeId: heldAttempt.id,
                                    worktreeBranch: heldAttempt.branch,
                                    triageMeta: { classification: "QUICK_FIX", planId: heldPlanId },
                                });
                                assertEquals(changed.ok, true);
                                toolStarted.resolve();
                                if (await moveDuringRead.promise) {
                                    const changedAgain = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                                        planName: "checkout-command-fixture",
                                        executionCwd: executionRoot,
                                        executionAgent: "engineer",
                                        triageMeta: { classification: "QUICK_FIX" },
                                    });
                                    assertEquals(changedAgain.ok, true);
                                    movedDuringRead.resolve();
                                }
                                await releaseTool.promise;
                                return { content: [{ type: "text", text: "Released" }], details: {} };
                            },
                        },
                    ],
                });
                try {
                    await Promise.race([
                        toolStarted.promise,
                        held.then((result) => {
                            throw new Error(`The writer did not enter the tool: ${JSON.stringify(result)}`);
                        }),
                    ]);
                    assertEquals(store.inspectSessionActivation(session.runwieldSessionId).activation?.state, "active");
                    assertEquals(
                        store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                        initialSegment.segmentId,
                    );
                    assertEquals(
                        service.runtime.getRuntimeActiveExecutionWorkflow(sessionId)?.executionCwd,
                        heldCheckout,
                    );
                    assertEquals(
                        store.readSessionManifest(session.runwieldSessionId, project.projectId)?.generation,
                        committedBeforeTool,
                    );
                    for (const fromExternal of [false, true]) {
                        assertEquals(
                            (await list(session.runwieldSessionId, fromExternal)).find(
                                ({ name }) => name === "checkout",
                            )?.description,
                            "Uncheckpointed execution prompt",
                        );
                    }
                    assertStringIncludes(
                        await service.runtime.expandSessionSkillCommand(sessionId, "verify-checkout"),
                        "Held execution skill instructions",
                    );
                    const liveBefore = await service.timeline(session.runwieldSessionId, {
                        projectId: project.projectId,
                    });
                    const heldOperationId = store.inspectSessionActivation(session.runwieldSessionId).activation
                        ?.operationId;
                    assert(heldOperationId);
                    assertEquals(liveBefore.state, "active");
                    assert("commandCatalogKey" in liveBefore && liveBefore.commandCatalogKey);
                    const parked = join(projectRoot, "..", "held-checkout-parked");
                    await fsRename(heldCheckout, parked);
                    try {
                        await fsMkdir(join(heldCheckout, ".wld", "prompts"), { recursive: true });
                        await git(heldCheckout, ["init", "-b", "foreign"]);
                        await fsWriteFile(
                            join(heldCheckout, ".wld", "prompts", "foreign.md"),
                            "Foreign checkout prompt",
                        );
                        assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                        assertEquals((await requestOptions(session.runwieldSessionId, true)).status, 409);
                        await assertRejects(
                            () => service.runtime.listSessionPromptTemplates(sessionId),
                            Error,
                            "The Session checkout no longer belongs to this Project.",
                        );
                        assertEquals(
                            store.inspectSessionActivation(session.runwieldSessionId).activation?.state,
                            "active",
                        );
                    } finally {
                        await fsRm(heldCheckout, { recursive: true, force: true });
                        await fsRename(parked, heldCheckout);
                    }
                    await git(projectRoot, ["worktree", "move", heldCheckout, parked]);
                    await git(parked, ["checkout", "--detach"]);
                    await git(projectRoot, [
                        "worktree",
                        "add",
                        "-b",
                        "wrong-worktree",
                        heldCheckout,
                        heldAttempt.branch,
                    ]);
                    try {
                        assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                        assertEquals((await requestOptions(session.runwieldSessionId, true)).status, 409);
                    } finally {
                        await git(projectRoot, ["worktree", "remove", heldCheckout]);
                        await git(parked, ["checkout", heldAttempt.branch]);
                        await git(projectRoot, ["worktree", "move", parked, heldCheckout]);
                    }
                    const reading = service.runtime.listCatalogedSessionCommands(
                        project.projectId,
                        session.runwieldSessionId,
                    );
                    moveDuringRead.resolve(true);
                    await Promise.race([
                        movedDuringRead.promise,
                        held.then(() => {
                            throw new Error("The live writer finished before changing its checkout.");
                        }),
                    ]);
                    assertEquals(
                        (await reading).templates.find(({ name }) => name === "checkout")?.description,
                        "Execution checkout prompt",
                    );
                    const liveAfter = await service.timeline(session.runwieldSessionId, {
                        projectId: project.projectId,
                    });
                    assertEquals(liveAfter.state, "active");
                    assertEquals(
                        store.inspectSessionActivation(session.runwieldSessionId).activation?.operationId,
                        heldOperationId,
                    );
                    assertEquals(liveAfter.generation, liveBefore.generation);
                    assert("commandCatalogKey" in liveAfter && liveAfter.commandCatalogKey);
                    assert(liveAfter.commandCatalogKey !== liveBefore.commandCatalogKey);
                } finally {
                    moveDuringRead.resolve(false);
                    releaseTool.resolve();
                    assertEquals((await held).ok, true);
                }
                assertEquals(
                    (await list(session.runwieldSessionId, true)).find(({ name }) => name === "checkout")?.description,
                    "Execution checkout prompt",
                );

                const otherWriter = async <T>(
                    operation: (writer: ReturnType<typeof createSessionRuntime>, id: string) => Promise<T>,
                ): Promise<T> => {
                    const writer = createSessionRuntime({ ownerProcessKind: "tui" });
                    try {
                        const saved = store.getSessionById(session.runwieldSessionId);
                        const generation = store.inspectSessionActivation(session.runwieldSessionId).generation;
                        assert(saved && generation);
                        const adopted = writer.adoptManagedSession({
                            session: saved,
                            generation: generation.generation,
                        });
                        return await operation(writer, adopted.sessionId);
                    } finally {
                        await writer.closeAllSessions();
                    }
                };
                const workflowAt = (cwd: string): Parameters<typeof service.runtime.setActiveExecutionWorkflow>[1] => ({
                    planName: "checkout-command-fixture",
                    executionCwd: cwd,
                    executionAgent: "engineer",
                    triageMeta: { classification: "QUICK_FIX" },
                });

                assertEquals(
                    (
                        await otherWriter((writer, id) =>
                            writer.setActiveExecutionWorkflow(id, workflowAt(alternateRoot)),
                        )
                    ).ok,
                    true,
                );
                assertEquals(
                    store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                    initialSegment.segmentId,
                );
                assertEquals(service.runtime.getRuntimeActiveExecutionWorkflow(sessionId)?.executionCwd, executionRoot);
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Same-segment checkout prompt",
                );
                assertEquals(
                    (
                        await service.runtime.promptUserTurn(sessionId, {
                            initialRequest: "/checkout use the changed planning segment",
                        })
                    ).ok,
                    true,
                );
                assertStringIncludes(requests.at(-1) || "", "Same-segment checkout prompt");

                assertEquals((await otherWriter((writer, id) => writer.clearActiveExecutionWorkflow(id))).ok, true);
                assertEquals(
                    store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                    initialSegment.segmentId,
                );
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Primary checkout prompt",
                );
                assertEquals(
                    (
                        await service.runtime.promptUserTurn(sessionId, {
                            initialRequest: "/checkout use the cleared planning segment",
                        })
                    ).ok,
                    true,
                );
                assertStringIncludes(requests.at(-1) || "", "Primary checkout prompt");

                await otherWriter((writer, id) =>
                    writer.replaceSessionForExecutionFollowUp(id, workflowAt(rolloverRoot)),
                );
                const rolled = store.getCurrentSessionSegment(session.runwieldSessionId);
                assertEquals(rolled?.kind, "execution");
                assertEquals(rolled?.transcriptCwd, rolloverRoot);
                assertEquals(service.runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Committed rollover prompt",
                );
                assertEquals(
                    (await service.runtime.listSessionPromptTemplates(sessionId)).find(
                        ({ name }) => name === "checkout",
                    )?.description,
                    "Committed rollover prompt",
                );
                service.retainContinuationSession(session.runwieldSessionId, sessionId, "command-fixture");
                const generation = store.inspectSessionActivation(session.runwieldSessionId).generation;
                assert(generation);
                const submitted = await service.startContinuation({
                    projectId: project.projectId,
                    runwieldSessionId: session.runwieldSessionId,
                    expectedGeneration: generation.generation,
                    requestId: "use-checkout-prompt",
                    text: "/checkout show selected context",
                    images: [
                        {
                            base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                            mimeType: "image/png",
                        },
                    ],
                });
                let operation = service.getOperation(submitted.operationId);
                for (let attempt = 0; operation?.status === "running" && attempt < 200; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    operation = service.getOperation(submitted.operationId);
                }
                assertEquals(operation?.status, "completed", JSON.stringify(operation));
                assertStringIncludes(requests.at(-1) || "", "Committed rollover prompt");
                assertStringIncludes(requests.at(-1) || "", "show selected context");
                assertStringIncludes(requests.at(-1) || "", '"type":"image"');
                assertEquals((requests.at(-1) || "").includes("Primary checkout prompt"), false);
                assertEquals((requests.at(-1) || "").includes("Execution checkout prompt"), false);

                const path = manifestPath(dirname(initialSegment.transcriptPath), session.runwieldSessionId);
                const manifest = await fsReadFile(path, "utf8");
                const damaged = "unreadable Session manifest";
                await fsWriteFile(path, damaged);
                assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                assertEquals(await fsReadFile(path, "utf8"), damaged);
                await fsWriteFile(path, manifest);

                await git(projectRoot, ["worktree", "remove", "--force", rolloverRoot]);
                await fsMkdir(join(rolloverRoot, ".wld", "prompts"), { recursive: true });
                await git(rolloverRoot, ["init", "-b", "main"]);
                await fsWriteFile(join(rolloverRoot, ".wld", "prompts", "foreign.md"), "Foreign checkout prompt");
                const unavailable = await requestOptions(session.runwieldSessionId);
                assertEquals(unavailable.status, 400);
                assertStringIncludes(await unavailable.text(), "checkout no longer belongs to this Project");
            } finally {
                await external.close();
                externalStore.close();
                await service.close();
                store.close();
            }
        },
    );
});
