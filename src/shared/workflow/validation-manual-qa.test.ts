import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { mkdir, rename } from "node:fs/promises";
import { test } from "node:test";
import {
    ok as assert,
    match as assertMatch,
    partialDeepStrictEqual as assertObjectMatch,
    rejects as assertRejects,
} from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createManualQaCompletedTool } from "@runwield/session-runtime/host/qa-checklist";

import { HostedSession } from "@runwield/session-runtime/host";
import { RuntimeEventTypes, type RuntimeEventDraft } from "@runwield/session-runtime/events";
import { workflowEvents, WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";
import { runManualQaChecklistPrompt } from "@runwield/session-runtime/host/validation";

test("Manual QA runs the bundled isolated Operator and persists its visible checklist", async () => {
    await withRuntimeCommandFixture("validation-manual-qa-", async ({ projectRoot, setModelResponseFactory }) => {
        let modelContext = "";
        setModelResponseFactory((context) => {
            modelContext = JSON.stringify(context);
            return fauxAssistantMessage(
                fauxToolCall("manual_qa_completed", {
                    checklistMarkdown: "Manual verification steps for settings-panel\n- [ ] Save settings and reload.",
                }),
            );
        });
        const sessionManager = SessionManager.inMemory(projectRoot);
        let checklistDisplay: RuntimeEventDraft | undefined;
        let persistedAtDisplay = false;
        let acceptedAtDisplay = false;
        const hostedSession = new HostedSession({
            id: "manual-qa-persist",
            cwd: projectRoot,
            eventSink: (event) => {
                if (
                    event.type !== RuntimeEventTypes.ASSISTANT_TEXT_DELTA ||
                    event.workflowMessage !== "manual_qa_completed"
                )
                    return;
                checklistDisplay = event;
                persistedAtDisplay = sessionManager
                    .getBranch()
                    .some((entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist");
                acceptedAtDisplay = workflowEvents(hostedSession)
                    .pending()
                    .some((report) => report.kind === "manual_qa_completed");
            },
        });
        hostedSession.setRootSessionManager(sessionManager);

        const messages = await runManualQaChecklistPrompt({
            hostedSession,
            name: "settings-panel",
            classification: "PLANNED_CHANGE",
            context: "## Verification Plan\n- Manual: save settings and reload",
            cwd: projectRoot,
        });

        assertEquals(messages, []);
        assertStringIncludes(modelContext, "Name: settings-panel");
        assertStringIncludes(modelContext, "Classification: PLANNED_CHANGE");
        assertStringIncludes(modelContext, "save settings and reload");
        assertStringIncludes(modelContext, "Manual verification steps for <plan name>");
        const checklist = sessionManager
            .getBranch()
            .find((entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist");
        assert(checklist && checklist.type === "custom");
        assertEquals(checklist.customType, "runwield.manual_qa_checklist");
        const data = checklist.data;
        assert(data && typeof data === "object" && "toolCallId" in data && typeof data.toolCallId === "string");
        assertMatch(data.toolCallId, /^tool:/);
        assert(persistedAtDisplay);
        assertEquals(acceptedAtDisplay, false);
        assertObjectMatch(checklistDisplay, {
            type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
            agentName: "operator",
            delta: "Manual verification steps for settings-panel\n- [ ] Save settings and reload.",
            messageKind: "workflow",
            workflowMessage: "manual_qa_completed",
            toolCallId: data.toolCallId,
        });
        assertObjectMatch(data, {
            agentName: "Operator",
            text: "Manual verification steps for settings-panel\n- [ ] Save settings and reload.",
            name: "settings-panel",
            classification: "PLANNED_CHANGE",
        });
        await hostedSession.dispose();
    });
});

test("Manual QA displays the saved root checklist before accepting its Workflow report", async () => {
    await withRuntimeCommandFixture("validation-manual-qa-journal-", async ({ projectRoot }) => {
        const manager = SessionManager.create(projectRoot);
        manager.appendMessage(fauxAssistantMessage(fauxText("Validation passed.")));
        const sessionPath = manager.getSessionFile();
        assert(sessionPath);
        const checklistMarkdown = "Manual verification steps for settings-panel\n- [ ] Save settings and reload.";
        const call = fauxToolCall("manual_qa_completed", { checklistMarkdown });
        let customTypesAtDisplay: string[] | undefined;
        const hostedSession = new HostedSession({
            id: "manual-qa-journal",
            cwd: projectRoot,
            eventSink: (event) => {
                if (
                    event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA &&
                    event.workflowMessage === "manual_qa_completed"
                ) {
                    customTypesAtDisplay = SessionManager.open(sessionPath)
                        .getBranch()
                        .flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []));
                }
            },
        });
        hostedSession.setRootSessionManager(manager);
        const tool = createManualQaCompletedTool({
            hostedSession,
            name: "settings-panel",
            classification: "PLANNED_CHANGE",
        });
        try {
            const result = await tool.execute(
                call.id,
                { checklistMarkdown },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );

            assertEquals(result.details, { accepted: true, checklistMarkdown });
            assertEquals(customTypesAtDisplay, ["runwield.manual_qa_checklist"]);
        } finally {
            await hostedSession.dispose();
        }
        const reopened = new HostedSession({ id: "manual-qa-reopened", cwd: projectRoot });
        reopened.setRootSessionManager(SessionManager.open(sessionPath));
        try {
            const reports = reopened.getWorkflowEventJournalReader()?.read(WORKFLOW_TOOL_EVENT_CUSTOM_TYPE);
            assertEquals(reports?.length, 1);
            assertObjectMatch(reports?.[0], { state: "accepted", kind: "manual_qa_completed", toolCallId: call.id });
            const report = workflowEvents(reopened).claim({ kinds: ["manual_qa_completed"], owningSession: null });
            assertObjectMatch(report, { toolCallId: call.id, payload: { checklistMarkdown } });
        } finally {
            await reopened.dispose();
        }
    });
});

test("Manual QA cannot publish a checklist or Workflow report when the root transcript write fails", async () => {
    await withRuntimeCommandFixture(
        "validation-manual-qa-write-failure-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const manager = SessionManager.create(projectRoot);
            manager.appendMessage(fauxAssistantMessage(fauxText("Validation passed.")));
            const sessionPath = manager.getSessionFile();
            assert(sessionPath);
            await rename(sessionPath, `${sessionPath}.original`);
            await mkdir(sessionPath);

            const call = fauxToolCall("manual_qa_completed", {
                checklistMarkdown: "Manual verification steps for settings-panel\n- [ ] Save settings and reload.",
            });
            let toolError: string | undefined;
            setModelResponseFactory(() => fauxAssistantMessage(call));
            const displayedChecklists: string[] = [];
            const hostedSession = new HostedSession({
                id: "manual-qa-write-failure",
                cwd: projectRoot,
                eventSink(event) {
                    if (event.type === RuntimeEventTypes.TOOL_END && event.toolCallId === call.id && event.isError) {
                        toolError = event.output;
                    }
                    if (
                        event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA &&
                        event.workflowMessage === "manual_qa_completed"
                    ) {
                        displayedChecklists.push(event.delta);
                    }
                },
            });
            hostedSession.setRootSessionManager(manager);
            try {
                await assertRejects(
                    runManualQaChecklistPrompt({
                        hostedSession,
                        name: "settings-panel",
                        classification: "PLANNED_CHANGE",
                        context: "## Verification Plan\n- Manual: save settings and reload",
                        cwd: projectRoot,
                    }),
                    /Manual QA has not submitted a checklist/,
                );

                assertMatch(toolError ?? "", /EISDIR/);
                assertEquals(displayedChecklists, []);
                assertEquals(workflowEvents(hostedSession).pending(), []);
            } finally {
                await hostedSession.dispose();
            }
        },
    );
});
import {
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    runValidationLoop,
} from "./validation-test-helpers.ts";

test("Epic child Manual QA failure does not block verified delivery or continuation", async () => {
    const projectRoot = await makeValidationProjectRoot("epic", { classification: "PROJECT", status: "draft" });
    await makeValidationProjectRoot(
        "epic/01-one",
        {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        "# One\n\nimplemented child",
        projectRoot,
    );
    const uiAPI = makeUi();
    const hostedSession = makeRecordedSession("manual-qa-failure", uiAPI);
    hostedSession.setActiveExecutionWorkflow({
        planName: "epic/01-one",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "epic/01-one",
        planContent: "# One\n\nimplemented child",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        semanticReviewPort: { runIsolatedAgentSession: () => Promise.resolve([]) },
    });

    assertEquals(result.kind, "verified");
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/01-one"))?.attrs.status, "verified");
    assert(
        uiAPI.systemCalls.some(
            (call: { level: string; message: string }) =>
                call.level === "warning" && call.message.includes("RunWield could not save the test note"),
        ),
    );
});
