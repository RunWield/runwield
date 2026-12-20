import { openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { ValidationAttemptCheckpoint } from "@runwield/workflow/validation-attempt";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { writeSavedTuiPlan } from "./testing/saved-plan-fixture.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { emitSystemStatus, HostedSession } from "@runwield/session-runtime/host";
import {
    RuntimeEventTypes,
    type RuntimeSystemStatusEvent,
    type SessionRuntimeEvent,
} from "@runwield/session-runtime/events";
import { createValidationProgress } from "@runwield/workflow/state";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import { createChatView } from "./chat-view.ts";
import { attachTuiRuntimeAdapter } from "./runtime-adapter.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";
import { withSessionViewFixture } from "./testing/session-view-fixture.ts";
import { tuiSessionSidebarProjection } from "./session-sidebar.ts";

type HostedManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

test("accepted validation progress survives a cold Session and clears for a new workflow", () => {
    const root = mkdtempSync(join(tmpdir(), "sidebar-cold-"));
    try {
        const manager = SessionManager.create(root);
        manager.appendMessage(fauxAssistantMessage(fauxText("Started sample.")));
        const session = new HostedSession({ id: "before", cwd: root, sessionManager: manager as HostedManager });
        session.setWorkflowExecutionContext({ planName: "delivered", triageMeta: { status: "reviewed" } });
        const progress = createValidationProgress({
            kind: "workflow",
            stage: "terminal",
            outcome: "verified",
            cycle: 1,
            maxCycles: 3,
            checks: { ci: "passed", semanticReview: "passed", humanReview: "passed", merge: "passed" },
            message: "Delivered to plan/sample. Owner may open a PR to main.",
        });
        sessionValidationFeedback.emitStatus(session, progress.message || "Delivered", "success", progress);
        const resumed = new HostedSession({
            id: "after",
            cwd: root,
            sessionManager: SessionManager.open(manager.getSessionFile()!) as HostedManager,
        });
        assertEquals(resumed.getWorkflowContext()?.validationProgress?.outcome, "verified");
        const sidebar = tuiSessionSidebarProjection({ workflowContext: resumed.getWorkflowContext() }).workflow;
        assertEquals(
            sidebar.stages.filter((stage) => stage.id !== "repair").every((stage) => stage.state === "completed"),
            true,
        );
        assertEquals(sidebar.action, null);
        resumed.setWorkflowExecutionContext({ planName: "next", triageMeta: { status: "in_progress" } });
        assertEquals(resumed.getWorkflowContext()?.validationProgress, undefined);
        sessionValidationFeedback.emitStatus(resumed, "Starting next Plan.");
        assertEquals(sessionValidationFeedback.getProgress(resumed), undefined);
        assertEquals(
            tuiSessionSidebarProjection({ workflowContext: resumed.getWorkflowContext() }).workflow.currentStage?.id,
            "execution",
        );
    } finally {
        rmSync(root, { recursive: true });
    }
});

test("live Sessions in the same checkout carry their own cached progress on plain status lines", async () => {
    await withSessionViewFixture(async ({ runtime, host, sessionId, session, projectRoot }) => {
        const { sessionId: otherId } = await runtime.createSession({ cwd: projectRoot });
        const otherSession = host.requireSession(otherId);
        const statuses: RuntimeSystemStatusEvent[] = [];
        const captureStatus = (event: SessionRuntimeEvent) => {
            if (event.type === RuntimeEventTypes.SYSTEM_STATUS && event.message.includes("status line"))
                statuses.push(event);
        };
        const unsubscribeFirst = runtime.subscribeSessionEvents(sessionId, captureStatus);
        const unsubscribeOther = runtime.subscribeSessionEvents(otherId, captureStatus);
        try {
            const firstProgress = createValidationProgress({
                kind: "workflow",
                stage: "ci",
                cycle: 1,
                maxCycles: 3,
                checks: { ci: "running" },
            });
            const otherProgress = createValidationProgress({ ...firstProgress, cycle: 2 });
            sessionValidationFeedback.emitStatus(session, "Starting first CI run.", "info", firstProgress);
            sessionValidationFeedback.emitStatus(otherSession, "Retrying other CI run.", "info", otherProgress);
            assertEquals(session.getWorkflowContext()?.validationProgress, undefined);
            assertEquals(otherSession.getWorkflowContext()?.validationProgress, undefined);
            sessionValidationFeedback.emitStatus(session, "First status line.");
            sessionValidationFeedback.emitStatus(otherSession, "Other status line.");

            const nextOtherProgress = createValidationProgress({ ...otherProgress, cycle: 3 });
            sessionValidationFeedback.emitStatus(otherSession, "Retrying again.", "info", nextOtherProgress);
            sessionValidationFeedback.emitStatus(session, "First status line after other retry.");
            sessionValidationFeedback.emitStatus(otherSession, "Other status line after retry.");

            otherSession.setWorkflowExecutionContext({ planName: "next", triageMeta: { status: "in_progress" } });
            sessionValidationFeedback.emitStatus(otherSession, "Other status line for the new Plan.");
            sessionValidationFeedback.emitStatus(session, "First status line after other Plan changed.");

            assertEquals(
                statuses.map((event) => [event.sessionId, event.validationProgress]),
                [
                    [sessionId, firstProgress],
                    [otherId, otherProgress],
                    [sessionId, firstProgress],
                    [otherId, nextOtherProgress],
                    [otherId, undefined],
                    [sessionId, firstProgress],
                ],
            );
        } finally {
            unsubscribeFirst();
            unsubscribeOther();
        }
    });
});

for (const legacy of [false, true]) {
    test(`runtime completion survives panel clearing (legacy event: ${legacy})`, async () => {
        await withSessionViewFixture(async ({ runtime, sessionId, session }) => {
            session.setWorkflowExecutionContext({ planName: "sample", triageMeta: { status: "implemented" } });
            const terminal = new VirtualTerminal({ columns: 150, rows: 45 });
            const tui = new TuiAltScreen(terminal);
            const view = await createChatView({
                browser: NO_OPEN_BROWSER_PORT,
                documentLinks: null,
                tui,
                suppressStartupHeader: true,
                getSessionId: () => sessionId,
                sessionRuntime: runtime,
                setActiveModel: () => Promise.resolve({ status: "active" }),
            });
            const detach = attachTuiRuntimeAdapter({
                runtime,
                sessionId,
                uiAPI: view.uiAPI,
                browser: NO_OPEN_BROWSER_PORT,
                notifyRunWieldEvent: () => {},
            });
            try {
                tui.start();
                const progress = createValidationProgress({
                    kind: "workflow",
                    stage: "terminal",
                    outcome: "verified",
                    cycle: 1,
                    maxCycles: 3,
                    checks: { ci: "passed", semanticReview: "passed", humanReview: "passed", merge: "passed" },
                });
                if (legacy) {
                    emitSystemStatus(session, "Delivered to the Plan branch.", {
                        level: "success",
                        validationProgress: progress,
                    });
                } else
                    sessionValidationFeedback.emitStatus(session, "Delivered to the Plan branch.", "success", progress);
                await runtime.clearActiveExecutionWorkflow(sessionId);
                tui.renderNow(true);
                await terminal.flush();
                const screen = terminal.getScreenText();
                assertStringIncludes(screen, "✓ Planning");
                assertStringIncludes(screen, "✓ Publication");
                assertEquals(screen.includes("ctrl+enter"), false);
                const capture = env.WLD_SIDEBAR_CAPTURE;
                if (capture) {
                    await writeFile(
                        capture,
                        JSON.stringify({
                            columns: 150,
                            rows: 45,
                            lines: terminal.getViewportLines(),
                            output: terminal.writes,
                        }),
                    );
                }
            } finally {
                detach.dispose();
                view.dispose();
                tui.stop();
            }
        });
    });
}

test("runtime resumes saved Code Review from its name without stale Plan content", async () => {
    await withSessionViewFixture(async ({ runtime, sessionId, session, projectRoot }) => {
        const plan = await writeSavedTuiPlan(projectRoot, "resume-review", "# Saved Code Review", "reviewed");
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const writer = await plans.lock(plan.id, "saved Code Review fixture");
        try {
            const { executionId, approvedHash } = plan.state;
            if (!executionId || !approvedHash) throw new Error("Expected an approved and reviewed Plan.");
            const checkpoint: ValidationAttemptCheckpoint = {
                version: 1,
                attemptId: executionId,
                approval: approvedHash,
                generation: crypto.randomUUID(),
                step: "human",
                nextPhase: "delivery",
                state: "ready",
                expectedStatus: "reviewed",
                updatedAt: new Date().toISOString(),
                rounds: 1,
                repairs: 0,
                ledger: { items: [], sequence: 0 },
                deliveryEvidence: [],
            };
            await plans.saveValidationCheckpoint(writer, JSON.stringify(checkpoint), planRevision(plan));
        } finally {
            await plans.unlock(writer);
        }
        setExactProjectCustomSetting("codereview", "always", projectRoot);
        session.setWorkflowExecutionContext({ planName: "resume-review", triageMeta: { status: "reviewed" } });
        let reviews = 0;
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction(request) {
                if (request.type === "code_review") {
                    reviews++;
                    return { outcome: "canceled" };
                }
                return { outcome: "selected", value: "stop" };
            },
        });
        const result = await runtime.runValidation(sessionId, {
            planName: "resume-review",
            planContent: "",
            triageMeta: { status: "implemented" },
            trigger: "session_resume",
        });
        assertEquals(result?.kind, "paused");
        assertEquals(reviews, 1);
        assertEquals(
            tuiSessionSidebarProjection(runtime.getSessionSnapshot(sessionId) || {}).workflow.action?.label,
            "Reopen Code Review",
        );
    });
});
