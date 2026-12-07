import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { renameSync, watch, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { createInteractiveSessionRuntime, type InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import {
    beginSlicerContextPhase,
    createSlicerFinalizeTool,
    openSlicerDecomposition,
    runSlicerAgent,
} from "@runwield/session-runtime/slicer";
import {
    checkoutFixture,
    saveEpic,
    createSessionFixture,
    childDescriptor,
    executeFinalizeTool,
    type SlicerFinalizeParams,
} from "./workflow-slicer-test-fixture.ts";

test("Slicer starts a clean context phase and receives persisted Epic and child evidence", async () => {
    await withRuntimeCommandFixture("workflow-slicer-agent-", async ({ projectRoot, setModelResponseFactory }) => {
        await saveEpic(projectRoot);
        await seedPlan(projectRoot, "epic-a/01-child", "# Child", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "epic-a",
            order: 1,
            summary: "Child slice",
            affectedPaths: ["src/child.ts"],
            tickets: [{ url: "https://tracker.example/TICKET-1" }],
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
            fixture.hostedSession.dispose();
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
            fixture.hostedSession.dispose();
        }
    });
});

test("Slicer finalizes the decomposition in the Plan Store without creating a Git branch", async () => {
    await withRuntimeCommandFixture("workflow-slicer-finalize-", async ({ projectRoot }) => {
        await git(projectRoot, ["init", "--initial-branch=main"]);
        await git(projectRoot, [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "primary",
        ]);
        await saveEpic(projectRoot);
        const tool = createSlicerFinalizeTool({ planName: "epic-a", cwd: projectRoot });
        const result = await executeFinalizeTool(tool, {
            confirmation: "yes, finalize",
            children: [
                {
                    order: 1,
                    title: "Child",
                    summary: "Child summary",
                    affectedPaths: ["src/child.ts"],
                    dependencies: [],
                    tickets: [{ url: "https://tracker.example/TICKET-2" }],
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    workKind: "DOCUMENTATION",
                    content: "# Child",
                },
            ],
        });

        assertEquals(result.details.status, "ready_for_work");
        assertEquals(result.details.children, ["epic-a/child"]);
        assert(!result.content[0].text.includes("The Epic branch is not ready yet"), result.content[0].text);
        assertEquals(await git(projectRoot, ["branch", "--list", "feature-base"]), "");
        const epic = await checkoutPlanDocuments.open(projectRoot).load("epic-a");
        const child = await checkoutPlanDocuments.open(projectRoot).load("epic-a/child");
        assertEquals(epic?.attrs.status, "ready_for_work");
        assertEquals(child?.attrs.parentPlan, "epic-a");
        assertEquals(child?.attrs.targetBranch, "feature-base");
        assertEquals(child?.attrs.workKind, "DOCUMENTATION");
        assertEquals(child?.attrs.tickets, [{ url: "https://tracker.example/TICKET-2" }]);
    });
});

test("Slicer still seeds the Epic branch when the checkout owns the Plans", async () => {
    const projectRoot = await checkoutFixture.checkout();
    await withRetainedPlanFixture(projectRoot, async () => {
        await saveEpic(projectRoot, "ready_for_decomposition");
        await seedPlan(projectRoot, "epic-a/child", "# Child", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "epic-a",
            targetBranch: "feature-base",
            order: 1,
        });

        const tool = createSlicerFinalizeTool({ planName: "epic-a", cwd: projectRoot });
        const result = await executeFinalizeTool(tool, { confirmation: "yes, finalize" });

        assertEquals(result.details.status, "ready_for_work");
        assertStringIncludes(result.content[0].text, "Epic branch: feature-base");
        assertStringIncludes(await git(projectRoot, ["show", "feature-base:docs/plans/epic-a/child.md"]), "# Child");
    });
});

test("Slicer finalize reuses existing children and is idempotent after the Epic is ready", async () => {
    await withRuntimeCommandFixture("workflow-slicer-idempotent-", async ({ projectRoot }) => {
        await saveEpic(projectRoot, "ready_for_decomposition");
        await seedPlan(projectRoot, "epic-a/01-child", "# Child", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "epic-a",
            order: 1,
        });
        const tool = createSlicerFinalizeTool({ planName: "epic-a", cwd: projectRoot });
        const first = await executeFinalizeTool(tool, { confirmation: "yes, finalize" });
        const ready = await checkoutPlanDocuments.open(projectRoot).load("epic-a");
        const second = await executeFinalizeTool(tool, { confirmation: "yes, finalize again" });
        const replayed = await checkoutPlanDocuments.open(projectRoot).load("epic-a");

        assertEquals(first.details.status, "ready_for_work");
        assertEquals(first.details.writeResults, []);
        assertEquals(second.details.status, "ready_for_work");
        assertEquals(second.details.writeResults, []);
        assertEquals(replayed?.revision, ready?.revision);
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
            fixture.hostedSession.dispose();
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
            fixture.hostedSession.dispose();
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
            fixture.hostedSession.dispose();
        }
    });
});

test("Slicer rolls back a newly written retained child and can retry after a later child fails", async () => {
    const projectRoot = await checkoutFixture.checkout();
    await withRetainedPlanFixture(projectRoot, async () => {
        await saveEpic(projectRoot);
        const tool = createSlicerFinalizeTool({ planName: "epic-a", cwd: projectRoot });
        const children: NonNullable<SlicerFinalizeParams["children"]> = ["Working", "Manual QA"].map(
            (title, index) => ({
                title,
                order: index + 1,
                summary: title,
                dependencies: [],
                affectedPaths: [],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                content: `# ${title}`,
            }),
        );
        const result = await executeFinalizeTool(tool, { confirmation: "Finalize these children", children });
        const documents = checkoutPlanDocuments.open(projectRoot);
        assertStringIncludes(result.details.error, "reserved");
        assertEquals(await documents.load("epic-a/working"), null);
        assertEquals((await documents.load("epic-a"))?.attrs.status, "approved");
        const retry = await executeFinalizeTool(tool, {
            confirmation: "Finalize this child",
            children: [children[0]],
        });
        assertEquals(retry.details.status, "ready_for_work");
        assertEquals(retry.details.children, ["epic-a/working"]);
        assertEquals((await documents.load("epic-a/working"))?.attrs.targetBranch, "feature-base");
    });
});

test("Slicer restores the exact retained legacy draft when a later child fails", async () => {
    const projectRoot = await checkoutFixture.checkout();
    await withRetainedPlanFixture(projectRoot, async () => {
        await saveEpic(projectRoot);
        await seedPlan(projectRoot, "earlier", "# Earlier dependency\n");
        await seedPlan(projectRoot, "epic-a/99-working", "# Original body\n", {
            parentPlan: "epic-a",
            order: 99,
            planId: "legacy-working",
            dependencies: ["earlier"],
        });
        const before = await checkoutPlanDocuments.open(projectRoot).load("epic-a/99-working");
        assert(before);
        const result = await executeFinalizeTool(createSlicerFinalizeTool({ planName: "epic-a", cwd: projectRoot }), {
            confirmation: "Finalize these children",
            children: ["Working", "Manual QA"].map((title, index) => ({
                title,
                order: index + 1,
                summary: title,
                dependencies: [],
                affectedPaths: [],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                content: `# ${title}`,
            })),
        });
        assertStringIncludes(result.details.error, "reserved");
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("epic-a/99-working"))?.markdown,
            before.markdown,
        );
        assertEquals(await checkoutPlanDocuments.open(projectRoot).load("epic-a/working"), null);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic-a"))?.attrs.status, "approved");
    });
});

test("retained draft materialization rolls back earlier writes after a later draft is edited", async () => {
    const projectRoot = await checkoutFixture.checkout();
    await withRetainedPlanFixture(projectRoot, async () => {
        await saveEpic(projectRoot);
        const documents = checkoutPlanDocuments.open(projectRoot);
        const laterPath = await seedPlan(projectRoot, "epic-a/later", "# Original late draft", {
            parentPlan: "epic-a",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        const before = await documents.load("epic-a/later");
        assert(before);
        const editorVersion = before.markdown.replace("# Original late draft", "# Editor's late draft");
        const titles = ["First", "Middle", "Another", "Later"];
        const firstPath = laterPath.replace(/later\.md$/, "first.md");
        const editedFirst = "# Editor's newly published draft\n";
        let edited = false;
        // The new first file becomes visible only after all drafts have been checked.
        // Emulate an editor that writes directly to the later file during those writes.
        const watcher = watch(dirname(laterPath), (_event, name) => {
            if (edited || name !== "middle.md") return;
            writeFileSync(laterPath, editorVersion);
            const staged = firstPath + ".editor";
            writeFileSync(staged, editedFirst);
            renameSync(staged, firstPath);
            edited = true;
        });
        try {
            await rejects(
                checkoutEpicDecomposition.materializeDrafts(
                    projectRoot,
                    "epic-a",
                    titles.map((title) => ({
                        title,
                        summary: title,
                        dependencies: [],
                        affectedPaths: [],
                        content: `# ${title}`,
                    })),
                ),
                /changed on disk/,
            );
        } finally {
            watcher.close();
        }
        assert(edited);
        assertEquals((await documents.load("epic-a/first"))?.markdown, editedFirst);
        assertEquals(await documents.load("epic-a/middle"), null);
        assertEquals(await documents.load("epic-a/another"), null);
        assertEquals((await documents.load("epic-a/later"))?.markdown, editorVersion);
        assertEquals((await documents.load("epic-a"))?.attrs.status, "approved");
    });
});

test("the live and resumed Slicer reject a replacement Epic with the same name", async () => {
    await withRuntimeCommandFixture("slicer-identity-", async ({ projectRoot, setModelResponseFactories }) => {
        await saveEpic(projectRoot, "ready_for_decomposition");
        const documents = checkoutPlanDocuments.open(projectRoot);
        const original = await documents.load("epic-a");
        assert(original);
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
                    await renamePlan(projectRoot, "epic-a", "renamed-epic", original.revision);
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
            assertEquals((await documents.load("epic-a"))?.attrs.status, "ready_for_decomposition");
            assertEquals(await documents.load("epic-a/child"), null);
            assertEquals((await documents.load("renamed-epic"))?.attrs.planId, original.attrs.planId);
            const reopened = await executeFinalizeTool(
                createSlicerFinalizeTool({ cwd: projectRoot, planName: "renamed-epic" }),
                params,
            );
            assertEquals(reopened.details.status, "ready_for_work");
            assertEquals(reopened.details.children, ["renamed-epic/child"]);
        } finally {
            await restarted?.closeAllSessionsWhenIdle();
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

for (const retained of [false, true]) {
    test(`Slicer preserves omitted Work Kind and honors inherited and null branches in ${retained ? "retained checkout" : "Plan Store"}`, async () => {
        const run = async (root: string) => {
            await saveEpic(root, "ready_for_decomposition");
            await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [
                { ...childDescriptor("Inherits"), workKind: "DOCUMENTATION" },
                { ...childDescriptor("Suppresses"), targetBranch: null },
            ]);
            const documents = checkoutPlanDocuments.open(root);
            assertEquals((await documents.load("epic-a/inherits"))?.attrs.targetBranch, "feature-base");
            assertEquals((await documents.load("epic-a/suppresses"))?.attrs.targetBranch, undefined);
            const result = await executeFinalizeTool(createSlicerFinalizeTool({ cwd: root, planName: "epic-a" }), {
                confirmation: "Finalize",
                children: [childDescriptor("Inherits"), { ...childDescriptor("Suppresses"), targetBranch: null }],
            });
            assertEquals(result.details.status, "ready_for_work");
            assertEquals((await documents.load("epic-a/inherits"))?.attrs.targetBranch, "feature-base");
            assertEquals((await documents.load("epic-a/inherits"))?.attrs.workKind, "DOCUMENTATION");
            assertEquals((await documents.load("epic-a/suppresses"))?.attrs.targetBranch, undefined);
        };
        if (retained) {
            const root = await checkoutFixture.checkout();
            await withRetainedPlanFixture(root, () => run(root));
        } else {
            await withRuntimeCommandFixture("slicer-child-definition-", ({ projectRoot }) => run(projectRoot));
        }
    });
}
