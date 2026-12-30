import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { configureFixtureIdentity, git } from "../../test-support/git-test-fixture.ts";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { writeSavedTuiPlan } from "./testing/saved-plan-fixture.ts";
import process from "node:process";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { DEV_DELIVERY_REPORT } from "../workspace/server/dev-delivery-fixture.ts";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { getCapabilities, setCapabilities, TuiAltScreen } from "@earendil-works/pi-tui";
import { RunWieldTui } from "./tui.ts";
import { withSessionViewFixture } from "./testing/session-view-fixture.ts";
import { createChatView } from "./chat-view.ts";
import { createChatInputController } from "./chat-input-controller.ts";
import { attachTuiRuntimeAdapter } from "./runtime-adapter.ts";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { emitHostedSessionRuntimeEvent } from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = performance.now() + 5000;
    while (!predicate()) {
        if (performance.now() > deadline) throw new Error("Timed out waiting for completion UI");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

test("the terminal delivery card renders Markdown and opens its saved artifacts on click", async () => {
    await withSessionViewFixture(async ({ runtime, sessionId, session, projectRoot, store }) => {
        const plan = await writeSavedTuiPlan(projectRoot, "delivered-change", "# Saved Plan content", "verified");
        const { plans, workRecords } = openPlanStore(await projects.open(projectRoot));
        const record = await workRecords.write({
            name: "record",
            body: "# Saved Work Record content",
            planIds: [plan.id],
        });
        const savedSessionId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
        assert(savedSessionId);
        const segment = store.getCurrentSessionSegment(savedSessionId);
        assert(segment);
        const artifacts = [
            { kind: "plan", title: "Approved Plan", path: `plans/${plan.id}` },
            { kind: "report", title: "Delivery Report", path: `delivery/${plan.id}` },
            { kind: "work-record", title: "Work Record", path: `work-records/${record.id}` },
        ] as const;
        const report = {
            ...DEV_DELIVERY_REPORT,
            artifacts: artifacts.map((artifact) =>
                store.registerSessionArtifact(segment, { ...artifact, registeredBy: "delivery-report" }),
            ),
        };
        const writer = await plans.lock(plan.id, "save report");
        try {
            await plans.saveDeliveryReport(writer, JSON.stringify(report));
        } finally {
            await plans.unlock(writer);
        }
        await plans.archive(plan.id);
        const terminal = new VirtualTerminal({ columns: 140, rows: 80 });
        const opened: string[] = [];
        const browser = {
            open: (url: string) => {
                opened.push(url);
                return Promise.resolve(true);
            },
        };
        const tui = new RunWieldTui(terminal, browser);
        const view = await createChatView({
            browser,
            documentLinks: null,
            tui,
            sessionRuntime: runtime,
            getSessionId: () => sessionId,
            suppressStartupHeader: true,
            setActiveModel: () => Promise.resolve({ status: "active" }),
        });
        const adapter = attachTuiRuntimeAdapter({
            runtime,
            sessionId,
            uiAPI: view.uiAPI,
            browser,
            notifyRunWieldEvent: () => {},
        });
        const capabilities = getCapabilities();
        setCapabilities({ ...capabilities, hyperlinks: true });
        try {
            tui.start();
            emitHostedSessionRuntimeEvent(session, {
                type: RuntimeEventTypes.SYSTEM_STATUS,
                messageId: "delivery-report:fixture",
                message: "Plan published successfully",
                validationProgress: {
                    kind: "workflow",
                    cycle: 1,
                    maxCycles: 3,
                    totalCycle: 1,
                    stage: "terminal",
                    outcome: "verified",
                    deliveryReport: report,
                    checks: { ci: "passed", semanticReview: "passed", humanReview: "skipped", merge: "passed" },
                },
            });
            tui.renderNow(true);
            await terminal.flush();
            assertStringIncludes(terminal.getScreenText(), "│ Scenario");
            const readerContents = ["Saved Plan content", "Checked candidate:", "Saved Work Record content"];
            for (const [i, artifact] of artifacts.entries()) {
                const label = `${artifact.title} ↗`;
                const lines = terminal.getViewportLines();
                const row = lines.findIndex((line) => line.includes(label));
                assert(row >= 0, `Missing ${label}`);
                const col = lines[row].indexOf(label);
                terminal.input(`\x1b[<0;${col + 1};${row + 1}M`);
                terminal.input(`\x1b[<0;${col + 1};${row + 1}m`);
                await waitFor(() => opened.length === i + 1);
                const reader = await fetch(opened[i]);
                assertEquals(reader.status, 200);
                assertStringIncludes(await reader.text(), readerContents[i]);
            }
        } finally {
            adapter.dispose();
            view.dispose();
            tui.stop();
            setCapabilities(capabilities);
        }
    });
});

for (const columns of [60, 140]) {
    for (const choice of [
        "new",
        "load-plan",
        "escape",
        "record-failed",
        "record-retry",
        ...(columns === 140 ? ["record-user-verified"] : []),
    ]) {
        const noChanges = choice === "record-user-verified";
        const name = noChanges
            ? "CORE-VAL-20: the owner confirms a no-change Git Plan and sees the Work Record failure"
            : `completion choices stay visible at ${columns} columns and ${choice} works`;
        test(name, async () => {
            await withSessionViewFixture(async ({ runtime, sessionId, session, projectRoot, setModelMessages }) => {
                if (noChanges) {
                    await git(projectRoot, ["init", "-b", "main"]);
                    await configureFixtureIdentity(projectRoot);
                    await git(projectRoot, ["commit", "--allow-empty", "-m", "fixture base"]);
                } else {
                    await writeSavedTuiPlan(projectRoot, "next-change", "# Next change\n");
                }
                if (choice === "record-retry") {
                    const plan = await writeSavedTuiPlan(projectRoot, "record-retry", "# Delivered", "verified");
                    const { workRecords } = openPlanStore(await projects.open(projectRoot));
                    await workRecords.write({
                        name: "existing",
                        body: "# Existing Work Record",
                        planIds: [plan.id],
                        sourceKey: `plan:${plan.id}`,
                    });
                }
                const capture = process.env["RUNWIELD_DELIVERY_SCREENSHOT"] && columns === 140 && choice === "new";
                const checkReportUpdate = columns === 140 && choice === "escape";
                const terminal = new VirtualTerminal({
                    columns,
                    rows: checkReportUpdate ? 100 : capture ? 54 : 30,
                });
                let activeId = sessionId;
                const tui = new TuiAltScreen(terminal);
                const view = await createChatView({
                    browser: NO_OPEN_BROWSER_PORT,
                    documentLinks: null,
                    tui,
                    sessionRuntime: runtime,
                    getSessionId: () => activeId,
                    suppressStartupHeader: true,
                    setActiveModel: () => Promise.resolve({ status: "active" }),
                });
                const attach = () =>
                    attachTuiRuntimeAdapter({
                        runtime,
                        sessionId: activeId,
                        uiAPI: view.uiAPI,
                        browser: NO_OPEN_BROWSER_PORT,
                        notifyRunWieldEvent: () => {},
                        onSessionComplete: (...completion) => controller.offerSessionCompletion(...completion),
                    });
                const controller = createChatInputController({
                    view,
                    uiAPI: view.uiAPI,
                    runtime,
                    getSessionId: () => activeId,
                    getProjectRoot: () => projectRoot,
                    sessionStartedAt: new Date().toISOString(),
                    isModelSetupRecoveryCommand: () => false,
                    shouldBlockForModelSetup: () => false,
                    replaceRuntimeSession: (id) => {
                        adapter.dispose();
                        runtime.closeSession(activeId);
                        activeId = id;
                        adapter = attach();
                        view.resetForSessionReplacement();
                    },
                    markCtrlCPendingExit() {},
                    isCtrlCPendingExit: () => false,
                });
                let adapter = attach();
                tui.start();
                try {
                    const originalId = activeId;
                    for (let i = 0; i < 40; i++) {
                        view.uiAPI.appendSystemMessage(`Earlier workflow activity ${i}`);
                    }
                    if (noChanges) {
                        const report = "Updated the shipping instructions in the external handbook.";
                        const { plans } = openPlanStore(await projects.open(projectRoot));
                        const plan = await plans.write({ name: "external-update", body: "# Update the handbook" });
                        await plans.approve(plan.id, approvalHash(plan.body));
                        const workflow = await openCheckoutWorkflow({
                            cwd: projectRoot,
                            planName: plan.name,
                            planId: plan.id,
                        });
                        const attempt = await workflow.startOrResume();
                        try {
                            await attempt.acceptCompletion({ executionReport: report });
                        } finally {
                            await attempt.release();
                        }
                        await workflowExecutionPreferences.update(projectRoot, "project", {
                            key: "autoGenerateWorkRecords",
                            enabled: true,
                        });
                        const noSubmission = fauxAssistantMessage(fauxText("No sections submitted."));
                        setModelMessages([noSubmission, noSubmission]);
                        const validation = runtime.runValidation(sessionId, {
                            planName: plan.name,
                            triageMeta: { planId: plan.id },
                        });
                        try {
                            await waitFor(() => terminal.getScreenText().includes("Mark verified"));
                            assertStringIncludes(terminal.getScreenText(), "No repository files changed");
                            assertStringIncludes(terminal.getScreenText(), report);
                            assertEquals((await plans.get(plan.id)).state.status, "implemented");
                            terminal.pressEnter();
                            assertEquals((await validation)?.kind, "verified");
                            const { state } = await plans.get(plan.id);
                            assertEquals(state.status, "user_verified");
                            assertEquals(state.validation.status, "pending");
                            assertEquals(state.publication.status, "pending");
                        } catch (error) {
                            // The prompt may not exist yet, so Escape would miss it.
                            runtime.cancelSession(sessionId, "stop");
                            await Promise.allSettled([validation]);
                            throw error;
                        }
                    } else {
                        emitHostedSessionRuntimeEvent(session, {
                            type: RuntimeEventTypes.SYSTEM_STATUS,
                            message: "Publishing the Plan",
                            validationProgress: {
                                kind: "workflow",
                                cycle: 1,
                                maxCycles: 3,
                                totalCycle: 1,
                                stage: "merge",
                                outcome: "running",
                                checks: {
                                    ci: "passed",
                                    semanticReview: "passed",
                                    humanReview: "skipped",
                                    merge: "running",
                                },
                            },
                        });
                        tui.renderNow(true);
                        await terminal.flush();
                        assertStringIncludes(terminal.getScreenText(), "Publishing");
                        const completion = {
                            type: RuntimeEventTypes.SYSTEM_STATUS,
                            messageId: "delivery-report:fixture-execution",
                            message: "Plan published successfully",
                            validationProgress: {
                                kind: "workflow",
                                cycle: 1,
                                maxCycles: 3,
                                totalCycle: 1,
                                stage: "terminal",
                                outcome: "verified",
                                workRecordFailed: choice.startsWith("record-"),
                                workRecordPlanName: "record-retry",
                                deliveryReport: DEV_DELIVERY_REPORT,
                                checks: {
                                    ci: "passed",
                                    semanticReview: "passed",
                                    humanReview: "skipped",
                                    merge: "passed",
                                },
                            },
                        } as const;
                        if (checkReportUpdate) {
                            emitHostedSessionRuntimeEvent(session, {
                                ...completion,
                                validationProgress: {
                                    ...completion.validationProgress,
                                    deliveryReport: {
                                        ...DEV_DELIVERY_REPORT,
                                        rows: DEV_DELIVERY_REPORT.rows.map((row) =>
                                            row.label === "Work Record" ? { ...row, outcome: "Unavailable" } : row,
                                        ),
                                    },
                                },
                            });
                            await waitFor(() => terminal.getScreenText().includes("Work Record: Unavailable"));
                        }
                        emitHostedSessionRuntimeEvent(session, completion);
                        if (checkReportUpdate) {
                            await waitFor(() => terminal.getScreenText().includes("Work Record: Created"));
                            assert(!terminal.getScreenText().includes("Work Record: Unavailable"));
                        }
                        emitHostedSessionRuntimeEvent(session, {
                            type: RuntimeEventTypes.BUSY_CHANGED,
                            busy: false,
                        });
                    }
                    await waitFor(() => terminal.getScreenText().includes("What would you like to do next?"));
                    const screen = terminal.getScreenText();
                    if (capture) {
                        await fsWriteFile(
                            process.env["RUNWIELD_DELIVERY_SCREENSHOT"] || "",
                            JSON.stringify({
                                columns,
                                lines: terminal.getViewportLines(),
                                ansi: terminal.writes,
                            }),
                        );
                    }
                    if (choice.startsWith("record-")) {
                        if (noChanges) {
                            assertStringIncludes(screen, "User Verified; Work Record failed.");
                            assert(!screen.includes("Code delivered"));
                        } else {
                            assertStringIncludes(screen, "Code delivered; Work Record failed.");
                        }
                        assertStringIncludes(screen, "wld wr backfill");
                        assertStringIncludes(screen, "Retry Work Record");
                        assert(!screen.includes("Session complete"));
                    } else {
                        assertStringIncludes(screen, "Session complete");
                    }
                    assertStringIncludes(screen, "Start a new session");
                    assertStringIncludes(screen, "Load a Plan");
                    assertStringIncludes(screen, "Quit");
                    assert(!screen.includes("Publishing running"));
                    assert(!screen.includes("Validation passed"));
                    if (choice === "record-retry") {
                        terminal.pressEnter();
                        await waitFor(() => terminal.getScreenText().includes("Session complete"));
                        assertEquals(activeId, originalId);
                        terminal.pressEscape();
                        await waitFor(() => !controller.isProcessingSubmission());
                        tui.renderNow(true);
                        await terminal.flush();
                    } else if (choice === "escape" || choice === "record-failed" || noChanges) {
                        terminal.pressEscape();
                        await terminal.flush();
                        await waitFor(() => !controller.isProcessingSubmission());
                        tui.renderNow(true);
                        await terminal.flush();
                        assertEquals(activeId, originalId);
                    } else {
                        if (choice === "load-plan") terminal.input("\x1b[B");
                        terminal.pressEnter();
                        await waitFor(() => activeId !== originalId);
                        assertEquals(runtime.getSessionSnapshot(activeId)?.activeAgent, "router");
                        if (choice === "load-plan") {
                            await waitFor(() => terminal.getScreenText().includes("Load Plan")).catch((error) => {
                                throw new Error(`${error}\n${terminal.getScreenText()}`);
                            });
                            assertStringIncludes(
                                terminal.getScreenText().replace(/ +/g, " "),
                                "Next change Planned Change Draft",
                            );
                            terminal.pressEscape();
                        }
                        await terminal.flush();
                        await waitFor(() => !controller.isProcessingSubmission());
                        tui.renderNow(true);
                        await terminal.flush();
                    }
                    assert(!terminal.getScreenText().includes("What would you like to do next?"));
                } finally {
                    terminal.pressEscape();
                    await controller.dispose();
                    adapter.dispose();
                    view.dispose();
                    tui.stop();
                }
            });
        });
    }
}

for (const choice of ["skip", "open", "dismiss"]) {
    test(`Code Review offer ${choice} removes selection controls without inventing an outcome`, async () => {
        await withSessionViewFixture(async ({ runtime, sessionId }) => {
            const terminal = new VirtualTerminal({ columns: 100, rows: 22 });
            const tui = new TuiAltScreen(terminal);
            const view = await createChatView({
                browser: NO_OPEN_BROWSER_PORT,
                documentLinks: null,
                tui,
                sessionRuntime: runtime,
                getSessionId: () => sessionId,
                suppressStartupHeader: true,
                setActiveModel: () => Promise.resolve({ status: "active" }),
            });
            const { createTuiInteractionAdapter } = await import("./runtime-interaction-adapter.ts");
            const adapter = createTuiInteractionAdapter(view.uiAPI, { browser: NO_OPEN_BROWSER_PORT });
            tui.start();
            try {
                const response = adapter.requestInteraction({
                    type: "select",
                    prompt: "Would you like to review the code?",
                    options: [
                        { value: "open", label: "Open code review" },
                        {
                            value: "skip",
                            label: "Skip code review",
                        },
                    ],
                    _meta: { presentation: "code_review_offer" },
                });
                await waitFor(() => terminal.getScreenText().includes("Skip code review"));
                if (choice === "dismiss") terminal.pressEscape();
                else {
                    if (choice === "skip") terminal.input("\x1b[B");
                    terminal.pressEnter();
                }
                const selected = await response;
                if (choice === "skip") view.uiAPI.appendSystemMessage("Code Review skipped", false, "RunWield");
                tui.renderNow(true);
                await terminal.flush();
                const text = terminal.getScreenText();
                assertEquals(text.includes("Would you like to review the code?"), false);
                assertEquals(text.includes("Skip code review"), false);
                assertEquals(text.includes("Open code review"), false);
                assertEquals(text.includes("Code Review skipped"), choice === "skip");
                assertEquals(text.includes("approved"), false);
                assertEquals(selected.outcome, choice === "dismiss" ? "canceled" : "selected");
                if (choice === "skip") {
                    assertEquals(text.split("Code Review skipped").length - 1, 1);
                    if (process.env["RUNWIELD_SKIP_SCREENSHOT"]) {
                        await fsWriteFile(
                            process.env["RUNWIELD_SKIP_SCREENSHOT"] || "",
                            JSON.stringify({ columns: 100, lines: terminal.getViewportLines(), ansi: terminal.writes }),
                        );
                    }
                }
            } finally {
                view.dispose();
                tui.stop();
            }
        });
    });
}
