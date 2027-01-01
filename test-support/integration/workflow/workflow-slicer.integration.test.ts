import { openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { createInteractiveSessionRuntime, type InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import {
    beginSlicerContextPhase,
    createSlicerFinalizeTool,
    openSlicerDecomposition,
    runSlicerAgent,
} from "@runwield/session-runtime/slicer";
import {
    saveEpic,
    createSessionFixture,
    childDescriptor,
    executeFinalizeTool,
} from "./workflow-slicer-test-fixture.ts";

test("Slicer starts a clean context phase and receives persisted Epic and child evidence", async () => {
    await withRuntimeCommandFixture("workflow-slicer-agent-", async ({ projectRoot, setModelResponseFactory }) => {
        await saveEpic(projectRoot);
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const epic = await plans.get("epic-a");
        await plans.write({
            name: "01-child",
            body: "# Child",
            parentId: epic.id,
            settings: {
                order: 1,
                summary: "Child slice",
                affectedPaths: "src/child.ts",
                tickets: "https://tracker.example/TICKET-1",
            },
        });
        let modelContext = "";
        setModelResponseFactory((context) => {
            modelContext = JSON.stringify(context.messages);
            return fauxAssistantMessage(fauxText("The Epic needs another decomposition turn."));
        });
        const fixture = createSessionFixture(projectRoot);
        fixture.sessionManager.appendMessage({
            role: "user",
            content: [{ type: "text", text: "architect deliberation that must be omitted" }],
            timestamp: Date.now(),
        });

        try {
            const result = await runSlicerAgent({
                planName: "epic-a",
                triageMeta: {
                    classification: "PROJECT",
                    complexity: "HIGH",
                    summary: "Epic A",
                    affectedPaths: ["src/epic.ts"],
                },
                reviewFeedback: "Keep the approved boundary.",
                reviewImages: [{ base64: "YXBwcm92ZWQ=", mimeType: "image/png" }],
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });

            assertEquals(result, { ok: true });
            assertEquals(fixture.hostedSession.getRootAgentName(), "slicer");
            assertStringIncludes(modelContext, "Keep the approved boundary.");
            assertStringIncludes(modelContext, "Direct Ticket references: https://tracker.example/TICKET-1");
            assertEquals(modelContext.includes("architect deliberation that must be omitted"), false);
            assertEquals(
                fixture.sessionManager
                    .buildSessionContext()
                    .messages.some(
                        (message) =>
                            message.role === "compactionSummary" &&
                            JSON.stringify(message).includes("Slicer phase context boundary"),
                    ),
                true,
            );
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("Slicer restores the prior Agent and reports an external model failure", async () => {
    await withRuntimeCommandFixture("workflow-slicer-failure-", async ({ projectRoot, settingsPath }) => {
        await saveEpic(projectRoot);
        await fsWriteFile(
            settingsPath,
            JSON.stringify({ defaultProvider: "missing-fixture-provider", defaultModel: "missing-model" }),
        );
        __resetSettingsForTests();
        const fixture = createSessionFixture(projectRoot);
        fixture.sessionManager.appendMessage({
            role: "user",
            content: [{ type: "text", text: "architect handoff" }],
            timestamp: Date.now(),
        });
        const statuses: string[] = [];
        fixture.hostedSession.setEventSink((event: SessionRuntimeEvent) => {
            if (event.type === "system_status") statuses.push(event.message);
        });

        try {
            const result = await runSlicerAgent({
                planName: "epic-a",
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });

            assertEquals(result.ok, false);
            assertStringIncludes(result.error ?? "", "Unknown settings default model");
            assertEquals(fixture.hostedSession.getRootAgentName(), "architect");
            assert(statuses.some((status) => status.includes("Slicer failed: Unknown settings default model")));
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("openSlicerDecomposition reads the persisted Plan and invokes the real Slicer machinery", async () => {
    await withRuntimeCommandFixture("workflow-slicer-open-", async ({ projectRoot, setModelMessages }) => {
        await saveEpic(projectRoot);
        setModelMessages([fauxAssistantMessage(fauxText("Continue decomposing the persisted Epic."))]);
        const fixture = createSessionFixture(projectRoot);

        try {
            const result = await openSlicerDecomposition({
                planName: "epic-a",
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });

            assertEquals(result, { ok: true, slicerInvoked: true });
            assertEquals(fixture.hostedSession.getRootAgentName(), "slicer");
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("Slicer opens after RunWield prepares the Epic branch and children inherit it", async () => {
    await withRuntimeCommandFixture("workflow-slicer-epic-branch-", async ({ projectRoot, setModelMessages }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await configureFixtureIdentity(projectRoot);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
        const base = await git(projectRoot, ["rev-parse", "HEAD"]);
        await git(projectRoot, ["switch", "-c", "epic/existing"]);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Existing Epic work"]);
        const existing = await git(projectRoot, ["rev-parse", "HEAD"]);
        await git(projectRoot, ["switch", "main"]);
        const { plans } = openPlanStore(await projects.open(projectRoot));
        for (const [name, settings, branch, expectedHead] of [
            ["default", {}, "epic/default", base],
            ["reported", { targetBranch: "epic/reported" }, "epic/reported", base],
            ["override", { deliveryBranch: "work/override" }, "work/override", base],
            ["existing", {}, "epic/existing", existing],
        ] as const) {
            const epic = await plans.write({ type: "epic", name, body: "# Epic", settings });
            const writer = await plans.lock(epic.id, "Test approval");
            await plans.saveReview({
                approved: true,
                documents: [
                    {
                        writer,
                        expectedRevision: planRevision(epic),
                        delivery: {
                            kind: "git",
                            target: "targetBranch" in settings ? settings.targetBranch : "main",
                            merge: "user",
                        },
                    },
                ],
            });
            await plans.unlock(writer);
            setModelMessages([fauxAssistantMessage(fauxText("Continue decomposing the persisted Epic."))]);
            const fixture = createSessionFixture(projectRoot);
            try {
                assertEquals(await openSlicerDecomposition({ planName: name, ...fixture }), {
                    ok: true,
                    slicerInvoked: true,
                });
                assertEquals(await git(projectRoot, ["rev-parse", `refs/heads/${branch}`]), expectedHead);
                const result = await executeFinalizeTool(
                    createSlicerFinalizeTool({ planName: name, cwd: projectRoot }),
                    {
                        confirmation: "The user approved this slice.",
                        children: [childDescriptor(`${name}-child`)],
                    },
                );
                assertEquals(result.details.error, "");
                assertEquals((await plans.get(`${name}-child`)).settings.targetBranch, undefined);
                assertEquals(await git(projectRoot, ["branch", "--list", "wld/*"]), "");
                assertEquals(await git(projectRoot, ["symbolic-ref", "--short", "HEAD"]), "main");
            } finally {
                await fixture.hostedSession.dispose();
            }
        }
    });
});

test("openSlicerDecomposition returns the real Slicer model failure at the Slicer stage", async () => {
    await withRuntimeCommandFixture("workflow-slicer-open-failure-", async ({ projectRoot, settingsPath }) => {
        await saveEpic(projectRoot);
        await fsWriteFile(
            settingsPath,
            JSON.stringify({ defaultProvider: "missing-fixture-provider", defaultModel: "missing-model" }),
        );
        __resetSettingsForTests();
        const fixture = createSessionFixture(projectRoot);

        try {
            const result = await openSlicerDecomposition({
                planName: "epic-a",
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });

            assertEquals(result.ok, false);
            if (result.ok) throw new Error("Expected Slicer failure");
            assertEquals(result.stage, "slicer");
            assertStringIncludes(result.error ?? "", "Unknown settings default model");
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("beginSlicerContextPhase leaves an already-active Slicer boundary unchanged", async () => {
    await withRuntimeCommandFixture("workflow-slicer-boundary-", async ({ projectRoot }) => {
        await Promise.resolve();
        const fixture = createSessionFixture(projectRoot, "architect");
        fixture.sessionManager.appendMessage({
            role: "user",
            content: [{ type: "text", text: "architect context" }],
            timestamp: Date.now(),
        });

        try {
            const first = beginSlicerContextPhase({
                planName: "epic-a",
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });
            fixture.hostedSession.setRootAgentName("slicer");
            const second = beginSlicerContextPhase({
                planName: "epic-a",
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
            });

            assertEquals(first?.manager, fixture.sessionManager);
            assertEquals(second, null);
            assertEquals(
                fixture.sessionManager.buildContextEntries().filter((entry) => entry.type === "compaction").length,
                1,
            );
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("the live and resumed Slicer reject a replacement Epic with the same name", async () => {
    await withRuntimeCommandFixture("slicer-identity-", async ({ projectRoot, setModelResponseFactories }) => {
        await saveEpic(projectRoot, "ready_for_decomposition");
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const original = await plans.get("epic-a");
        const runtime = createInteractiveSessionRuntime();
        let restarted: InteractiveSessionRuntime | undefined;
        const finalizeResults = (file: string) =>
            SessionManager.open(file)
                .getEntries()
                .flatMap((entry) =>
                    entry.type === "message" &&
                    entry.message.role === "toolResult" &&
                    entry.message.toolName === "slicer_finalize_decomposition"
                        ? [JSON.stringify(entry.message.content)]
                        : [],
                );
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "architect" });
            const params = { confirmation: "Yes, finalize", children: [childDescriptor("Child")] };
            setModelResponseFactories([
                async () => {
                    await plans.rename(original.id, "renamed-epic");
                    await saveEpic(projectRoot, "ready_for_decomposition");
                    return fauxAssistantMessage(fauxToolCall("slicer_finalize_decomposition", params));
                },
                () => fauxAssistantMessage(fauxText("The saved Epic changed. Reopen the original.")),
            ]);
            assertEquals((await runtime.runSlicerAgent(sessionId, { planName: "epic-a" })).ok, true);
            const live = await runtime.getSessionInfo(sessionId);
            assert(live && live.ok !== false);
            await runtime.closeAllSessionsWhenIdle();
            const liveResults = finalizeResults(live.file);
            assertEquals(liveResults.length, 1);
            assertStringIncludes(liveResults[0], "The Epic identity changed");

            restarted = createInteractiveSessionRuntime();
            const resumed = await restarted.resumeSession({
                cwd: projectRoot,
                sessionId: live.persistedId,
                sessionPath: live.file,
            });
            assertEquals(restarted.getSessionSnapshot(resumed.sessionId)?.activeAgent, "slicer");
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("slicer_finalize_decomposition", params)),
                () => fauxAssistantMessage(fauxText("Reopen the original Epic to continue.")),
            ]);
            assertEquals(
                (await restarted.promptUserTurn(resumed.sessionId, { initialRequest: "Try finalizing again." })).ok,
                true,
            );
            const finished = await restarted.getSessionInfo(resumed.sessionId);
            assert(finished && finished.ok !== false);
            const results = finalizeResults(finished.file);
            assertEquals(results.length, 2);
            assertStringIncludes(results[1], "The Epic identity changed");
            const replacement = await plans.get("epic-a");
            assertEquals(replacement.state.status, "ready_for_decomposition");
            assertEquals(
                (await plans.list()).filter(({ parentId }) => parentId === replacement.id),
                [],
            );
            assertEquals((await plans.get("renamed-epic")).id, original.id);
            const reopened = await executeFinalizeTool(
                createSlicerFinalizeTool({ cwd: projectRoot, planName: "renamed-epic" }),
                params,
            );
            assertEquals(reopened.details.status, "ready_for_work");
            assertEquals(reopened.details.children, ["Child"]);
        } finally {
            await restarted?.closeAllSessionsWhenIdle();
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
