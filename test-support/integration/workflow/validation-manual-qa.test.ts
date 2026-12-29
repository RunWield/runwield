import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { attachRecorder, makeUi, runValidationLoop } from "./validation-test-helpers.ts";
import { mkdir, rename } from "node:fs/promises";
import { test } from "node:test";
import {
    ok as assert,
    match as assertMatch,
    partialDeepStrictEqual as assertObjectMatch,
    rejects as assertRejects,
} from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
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
for (const enabled of [false, true]) {
    test(`an Epic child delivers and continues when Manual QA is ${enabled ? "enabled but fails" : "unset"}`, async () => {
        await withRuntimeCommandFixture("validation-epic-qa-", async ({ projectRoot, setModelResponseFactory }) => {
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const parent = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
            const first = await plans.write({
                name: "first",
                parentId: parent.id,
                body: "# First\n\nFeature to check.",
            });
            const next = await plans.write({
                name: "next",
                parentId: parent.id,
                dependencies: [first.id],
                body: "# Next",
            });
            const writer = await plans.lock(first.id, "validation");
            const approved = await plans.approve(first.id, approvalHash(first.body), writer);
            workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
            const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
            await plans.advance(writer, { type: "implement" }, planRevision(started));
            await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
            const reviewed = await plans.advance(writer, { type: "set_status", status: "reviewed" });
            await plans.saveValidationCheckpoint(
                writer,
                JSON.stringify({
                    version: 2,
                    attemptId: reviewed.state.executionId,
                    approval: reviewed.state.approvedHash,
                    generation: crypto.randomUUID(),
                    step: "publish",
                    state: "ready",
                    expectedStatus: "reviewed",
                    updatedAt: new Date().toISOString(),
                    rounds: 1,
                    ledger: { items: [], sequence: 0 },
                    deliveryEvidence: [],
                }),
                planRevision(reviewed),
            );
            await plans.unlock(writer);
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            if (enabled) setExactProjectCustomSetting("generateManualQaChecklist", true, projectRoot);
            await workflowExecutionPreferences.update(projectRoot, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planId: first.id, planName: first.name });
            const attempt = await workflow.resumeAttempt();
            const ui = makeUi();
            const session = attachRecorder(new HostedSession({ id: "manual-qa-failure", cwd: projectRoot }), ui);
            const validationWriter = await plans.lock(first.id, "resumed validation");
            session.setActiveExecutionWorkflow({ ...attempt.state, writer: validationWriter });
            let modelCalls = 0;
            setModelResponseFactory(() => {
                modelCalls++;
                return fauxAssistantMessage(fauxText("I could not prepare a checklist."));
            });
            try {
                const result = await runValidationLoop({
                    hostedSession: session,
                    planName: first.name,
                    planContent: first.body,
                    triageMeta: planTriage(await plans.get(first.id)),
                });
                assertEquals(result.kind, "verified", JSON.stringify(result));
                const saved = await plans.get(first.id);
                assertEquals(saved.state.status, "verified");
                const report = await plans.deliveryReport(first.id);
                assert(report);
                assertEquals(
                    parseDeliveryReport(report).rows.find(({ label }) => label === "Work Record")?.outcome,
                    "Disabled",
                );
                assertEquals(saved.manualQaAttachment, undefined);
                assertEquals(modelCalls, enabled ? 1 : 0);
                assertEquals(ui.messages.includes("Generating the manual QA test list..."), enabled);
                assertEquals(
                    ui.messages.some((message) => message.includes("RunWield could not make the test list")),
                    enabled,
                );
                const continuation = await resolveEpicContinuation({
                    cwd: projectRoot,
                    completedPlanId: first.id,
                    completedPlanName: first.name,
                });
                assertEquals(continuation.kind, "plan");
                assertEquals(continuation.childPlanName, next.name);
            } finally {
                await session.dispose();
                await plans.unlock(validationWriter).catch(() => undefined);
                await attempt.release();
            }
        });
    });
}
