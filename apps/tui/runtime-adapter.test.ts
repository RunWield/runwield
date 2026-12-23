import type { ValidationCheckResults } from "@runwield/workflow/state";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { test } from "node:test";
import { assertEquals, assertStringIncludes, assertThrows } from "../../test-support/assertions.ts";
import { emitHostedSessionRuntimeEvent, requestHostedSessionInteraction } from "@runwield/session-runtime/host";
import {
    type NotificationSurface,
    type RuntimeEventDraft,
    type RuntimeValidationProgress,
} from "@runwield/session-runtime/events";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { WorkflowContext } from "@runwield/session-runtime/events";
import stripAnsi from "strip-ansi";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import {
    attachTuiRuntimeAdapter,
    type TuiRuntimeAdapterOptions,
    type TuiRuntimeAdapterRegistration,
} from "./runtime-adapter.ts";
import { withSessionViewFixture, type SessionViewFixture } from "./testing/session-view-fixture.ts";
import { createUiApiFixture } from "./ui-api-test-fixture.ts";
import { initTUIWithPair, RunWieldTui, stopTUI } from "./tui.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";
import { readTerminalStatusReports, withTerminalStatusEnvironment } from "./testing/terminal-status-environment.ts";

interface AdapterFixture
    extends
        ReturnType<typeof createUiApiFixture>,
        Pick<SessionViewFixture, "runtime" | "sessionId" | "session" | "host"> {
    adapter: TuiRuntimeAdapterRegistration;
    options: TuiRuntimeAdapterOptions;
    notifications: string[];
    completions: string[];
    readStatusReports: () => string[];
    emit: (event: RuntimeEventDraft) => boolean;
    panel: () => string;
}

type AdapterCheck = (fixture: AdapterFixture) => void | Promise<void>;

async function withAdapter(
    check: AdapterCheck,
    context: WorkflowContext | null = { routingIntent: "PLANNED_CHANGE", complexity: "LOW" },
) {
    await withSessionViewFixture(async ({ runtime, sessionId, session, host }) => {
        session.replaceWorkflowContext(context);
        const ui = createUiApiFixture();
        const notifications: string[] = [];
        const completions: string[] = [];
        const terminal = new VirtualTerminal();
        const options: TuiRuntimeAdapterOptions = {
            runtime,
            sessionId,
            uiAPI: ui.uiAPI,
            browser: NO_OPEN_BROWSER_PORT,
            notifyRunWieldEvent: (reason) => notifications.push(reason),
            onSessionComplete: (id) => completions.push(id),
        };
        await withTerminalStatusEnvironment(async () => {
            try {
                initTUIWithPair({ terminal, tui: new RunWieldTui(terminal) });
                const adapter = attachTuiRuntimeAdapter(options);
                try {
                    await check({
                        ...ui,
                        runtime,
                        sessionId,
                        session,
                        host,
                        adapter,
                        options,
                        notifications,
                        completions,
                        readStatusReports: () => readTerminalStatusReports(terminal.writes),
                        emit: (event) => emitHostedSessionRuntimeEvent(session, event),
                        panel: () => stripAnsi(ui.validation.render(120).join("\n")),
                    });
                } finally {
                    adapter.dispose();
                }
            } finally {
                ui.close();
                stopTUI();
            }
        });
    });
}
const checks: ValidationCheckResults = {
    ci: "passed",
    semanticReview: "passed",
    humanReview: "skipped",
    merge: "passed",
};
const progress = (outcome: RuntimeValidationProgress["outcome"] = "running"): RuntimeValidationProgress => ({
    kind: "workflow",
    cycle: 1,
    maxCycles: 3,
    totalCycle: 1,
    outcome,
    stage: outcome === "running" ? "semantic_review" : "terminal",
    checks: { ...checks, merge: outcome === "failed" ? "failed" : "passed" },
});
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("CORE-TUI-STATUS-1: real runtime events report Agent activity and clear resolved or canceled requests", async () => {
    await withAdapter(({ emit, readStatusReports }) => {
        emit({ type: "agent_changed", agentName: "planner", displayName: "Planner" });
        emit({ type: "busy_changed", busy: true });
        emit({
            type: "interaction_requested",
            interactionId: "review",
            interactionType: "plan_review",
            prompt: "Review?",
        });
        emit({
            type: "interaction_requested",
            interactionId: "question",
            interactionType: "text",
            prompt: "Continue?",
        });
        emit({ type: "interaction_canceled", interactionId: "question" });
        emit({ type: "interaction_resolved", interactionId: "review" });
        emit({ type: "busy_changed", busy: false });
        assertEquals(readStatusReports(), [
            "\x1b]7501;state=idle:app=runwield\x1b\\",
            "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
            "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=UmV2aWV3Pw==\x1b\\",
            "\x1b]7501;state=blocked:app=runwield:kind=question:msg=Q29udGludWU/\x1b\\",
            "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=UmV2aWV3Pw==\x1b\\",
            "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
            "\x1b]7501;state=done:app=runwield:msg=UGxhbm5lciBmaW5pc2hlZA==\x1b\\",
        ]);
    });
});

test("attaching to pending requests reports blocked before any busy status", async () => {
    await withAdapter(async ({ adapter, runtime, host, session: original, options, readStatusReports }) => {
        adapter.dispose();
        const { sessionId } = await runtime.createSession({
            cwd: original.cwd,
            deferPersistenceUntilFirstMessage: true,
        });
        const session = host.requireSession(sessionId);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: () => new Promise(() => {}),
        });
        session.beginTurn("active-turn");
        const review = new AbortController();
        const question = new AbortController();
        const reviewResult = requestHostedSessionInteraction(
            session,
            { id: "review", type: "plan_review", prompt: "Review?" },
            review.signal,
        );
        const questionResult = requestHostedSessionInteraction(
            session,
            { id: "question", type: "text", prompt: "Continue?" },
            question.signal,
        );
        const start = readStatusReports().length;
        try {
            const attached = attachTuiRuntimeAdapter({ ...options, sessionId });
            try {
                assertEquals(readStatusReports().slice(start), [
                    "\x1b]7501;state=blocked:app=runwield:kind=question:msg=Q29udGludWU/\x1b\\",
                ]);
                question.abort();
                assertEquals((await questionResult).outcome, "canceled");
                assertEquals(
                    readStatusReports().at(-1),
                    "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=UmV2aWV3Pw==\x1b\\",
                );
                review.abort();
                assertEquals((await reviewResult).outcome, "canceled");
                assertEquals(
                    readStatusReports().at(-1),
                    "\x1b]7501;state=working:app=runwield:msg=UnVuV2llbGQgaXMgd29ya2luZw==\x1b\\",
                );
            } finally {
                attached.dispose();
            }
        } finally {
            question.abort();
            review.abort();
            await Promise.all([reviewResult, questionResult]);
            session.endTurn("active-turn");
        }
    });
});

test("CORE-TUI-STATUS-2: replaying a past busy period leaves the resumed Session idle", async () => {
    await withAdapter(({ emit, readStatusReports }) => {
        emit({ type: "agent_changed", agentName: "planner", displayName: "Planner", _meta: { replay: true } });
        emit({ type: "busy_changed", busy: true, _meta: { replay: true } });
        emit({ type: "busy_changed", busy: false, _meta: { replay: true } });
        assertEquals(readStatusReports(), [
            "\x1b]7501;state=idle:app=runwield\x1b\\",
            "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
            "\x1b]7501;state=idle:app=runwield\x1b\\",
        ]);
    });
});

test("Session replacement clears a pending interaction and a finished turn", async () => {
    await withAdapter(async ({ emit, runtime, sessionId, session, readStatusReports }) => {
        const next = await runtime.createSession({ cwd: session.cwd });
        emit({ type: "busy_changed", busy: true });
        emit({ type: "busy_changed", busy: false });
        emit({ type: "interaction_requested", interactionId: "review", interactionType: "plan_review" });
        assertEquals(readStatusReports().at(-1), "\x1b]7501;state=blocked:app=runwield:kind=permission\x1b\\");
        emit({
            type: "session_replaced",
            reason: "prompt_template",
            templateName: "follow-up",
            oldSessionId: sessionId,
            newSessionId: next.sessionId,
        });
        assertEquals(readStatusReports().at(-1), "\x1b]7501;state=idle:app=runwield\x1b\\");
    });
});

test("TUI keeps each interview question with its labeled answer, without provisional answers", async () => {
    await withAdapter(async ({ runtime, sessionId, emit, terminal, allText }) => {
        const scopePrompt = "Which scope should we use?";
        const commandPrompt = "Which command should we run?";
        const steps = [
            { prompt: scopePrompt, options: [{ value: "scoped", label: "Scoped change" }], input: "" },
            { prompt: commandPrompt, options: [{ value: "other", label: "Other" }], input: "" },
            { prompt: `Please specify your answer for: "${commandPrompt}"`, input: "bun run ci" },
        ];
        for (const { prompt, options, input } of steps) {
            const pending = runtime.requestInteraction(sessionId, {
                type: options ? "select" : "text",
                prompt,
                options,
                _meta: { source: "user_interview" },
            });
            for (let attempt = 0; attempt < 200 && !allText().includes(prompt); attempt++) await tick();
            assertStringIncludes(allText(), prompt);
            if (input) terminal.typeText(input);
            terminal.pressEnter();
            assertEquals((await pending).value, options?.[0].value ?? input);
        }
        emit({
            type: "tool_end",
            toolCallId: "interview",
            toolName: "user_interview",
            title: "user_interview",
            kind: "execute",
            output: "interview_result_json:",
            content: [],
            details: {
                status: "completed",
                answers: [
                    { prompt: scopePrompt, value: "scoped", valueLabel: "Scoped change" },
                    { prompt: commandPrompt, value: "other", valueLabel: "Other", otherText: "bun run ci" },
                ],
            },
            isError: false,
            durationMs: 10,
        });
        assertEquals(
            allText()
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
            [scopePrompt, "Answer: Scoped change", commandPrompt, "Answer: Other: bun run ci"],
        );
    });
});

test("real TUI renders semantic messages, tool results and safe failures without duplicate diagnostics", async () => {
    await withAdapter(({ emit, allText, uiAPI }) => {
        emit({ type: "user_message", text: "Inspect this change", images: [] });
        emit({
            type: "assistant_thinking_delta",
            messageId: "thought",
            delta: "Inspecting the implementation",
            agentName: "Guide",
        });
        emit({ type: "assistant_thinking_end", messageId: "thought", agentName: "Guide" });
        emit({ type: "tool_start", toolCallId: "read", toolName: "read", title: "read README.md", kind: "read" });
        emit({
            type: "tool_end",
            toolCallId: "read",
            toolName: "read",
            title: "read",
            kind: "execute",
            output: "Important file contents",
            content: [{ type: "text", text: "Important file contents" }],
            details: null,
            isError: false,
            durationMs: 10,
        });
        if (!uiAPI.toggleToolOutputsExpanded) throw new Error("Expected tool-output toggle");
        uiAPI.toggleToolOutputsExpanded();
        emit({
            type: "assistant_text_delta",
            messageId: "answer",
            delta: "The change is ready.",
            agentName: "Guide",
            messageKind: "assistant",
        });
        emit({ type: "system_status", level: "error", message: "Blocked: read_file" });
        emit({ type: "terminal_error", message: "Blocked: read_file", messageAlreadyReported: true });
        emit({
            type: "terminal_error",
            message: "The model service stopped responding before the reply was complete.",
            error: "SECRET diagnostic stack",
        });
        for (const expected of [
            "Inspect this change",
            "Inspecting the implementation",
            "Important file contents",
            "The change is ready.",
            "The model service stopped responding",
        ])
            assertStringIncludes(allText(), expected);
        assertEquals(allText().split("Blocked: read_file").length - 1, 1);
        assertEquals(allText().includes("SECRET"), false);
    });
});

test("real TUI validation reports survive model changes and clear on settlement or failure", async () => {
    await withAdapter(({ emit, panel, allText }) => {
        emit({ type: "model_changed", model: "test/model" });
        emit({ type: "thinking_level_changed", thinkingLevel: "medium" });
        emit({
            type: "assistant_text_delta",
            messageId: "implementation",
            delta: "Feature implemented",
            agentName: "Engineer",
            messageKind: "workflow",
            workflowMessage: "task_completed",
        });
        emit({ type: "system_status", message: "Checking changes", level: "info", validationProgress: progress() });
        emit({
            type: "assistant_text_delta",
            messageId: "review",
            delta: "Missing guard",
            agentName: "Reviewer",
            messageKind: "workflow",
            workflowMessage: "review_report_update",
            approved: false,
        });
        assertStringIncludes(panel(), "Feature implemented");
        assertStringIncludes(panel(), "Missing guard");
        assertEquals(stripAnsi(allText()).split("Missing guard").length - 1, 1);
        emit({
            type: "system_status",
            message: "Validation complete",
            level: "success",
            validationProgress: progress("verified"),
        });
        assertEquals(panel(), "");
        emit({ type: "system_status", message: "Checking another change", validationProgress: progress() });
        emit({ type: "terminal_error", message: "Runtime crashed" });
        assertEquals(panel(), "");
        assertStringIncludes(allText(), "Runtime crashed");
    });
});

test("ordinary operations do not leak old completion reports into a later validation", async () => {
    await withAdapter(
        ({ emit, panel }) => {
            emit({
                type: "assistant_text_delta",
                messageId: "operation",
                delta: "Ordinary operation done",
                agentName: "Operator",
                messageKind: "workflow",
                workflowMessage: "task_completed",
            });
            emit({ type: "system_status", message: "Checking", validationProgress: progress() });
            assertEquals(panel().includes("Ordinary operation done"), false);
        },
        { routingIntent: "OPERATION", complexity: "LOW" },
    );
    await withAdapter(({ emit, panel }) => {
        emit({
            type: "assistant_text_delta",
            messageId: "old",
            delta: "Old completion",
            agentName: "Engineer",
            messageKind: "workflow",
            workflowMessage: "task_completed",
        });
        emit({ type: "user_message", text: "A new request", images: [] });
        emit({ type: "system_status", message: "Checking", validationProgress: progress() });
        assertEquals(panel().includes("Old completion"), false);
    });
});

test("replayed thinking and hidden workflow plumbing stay out of the transcript", async () => {
    await withAdapter(({ emit, allText, runtime, sessionId }) => {
        emit({
            type: "assistant_thinking_delta",
            messageId: "old",
            delta: "old private thought",
            agentName: "Guide",
            _meta: { replay: true },
        });
        emit({ type: "assistant_thinking_end", messageId: "old", agentName: "Guide", _meta: { replay: true } });
        emit({
            type: "tool_start",
            toolCallId: "triage",
            toolName: "triage_report",
            title: "triage_report",
            kind: "execute",
        });
        emit({
            type: "tool_end",
            toolCallId: "triage",
            toolName: "triage_report",
            title: "triage_report",
            kind: "execute",
            output: "hidden plumbing",
            content: [],
            details: null,
            isError: false,
            durationMs: 0,
        });
        emit({ type: "user_message", text: "!printf local-output", images: [] });
        emit({
            type: "tool_start",
            toolCallId: "local",
            toolName: "bash",
            title: "! printf local-output",
            kind: "execute",
        });
        emit({
            type: "tool_end",
            toolCallId: "local",
            toolName: "bash",
            title: "bash",
            kind: "execute",
            output: "local-output",
            content: [],
            details: null,
            isError: false,
            durationMs: 0,
        });
        assertEquals(allText().includes("old private thought"), false);
        assertEquals(allText().includes("hidden plumbing"), false);
        assertEquals(allText().includes("!printf local-output"), false);
        assertStringIncludes(allText(), "! printf local-output");
        runtime.requestSessionHelp(sessionId);
        assertStringIncludes(allText(), "Keyboard shortcuts");
    });
});

test("a duplicate TUI attachment cannot duplicate output and disposal settles an active real prompt", async () => {
    await withAdapter(async ({ options, adapter, runtime, sessionId, terminal, allText, uiAPI, emit }) => {
        assertThrows(() => attachTuiRuntimeAdapter(options), Error, "already attached");
        emit({
            type: "assistant_text_delta",
            messageId: "answer",
            delta: "Only once",
            agentName: "Guide",
            messageKind: "assistant",
        });
        assertEquals(allText().split("Only once").length - 1, 1);
        const pending = uiAPI.promptText("Pending question");
        assertStringIncludes(allText(), "Pending question");
        adapter.dispose();
        assertEquals(await pending, null);
        const next = attachTuiRuntimeAdapter(options);
        try {
            const question = runtime.requestInteraction(sessionId, { type: "text", prompt: "Next question" });
            for (let attempt = 0; attempt < 200 && !allText().includes("Next question"); attempt++)
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
            assertStringIncludes(allText(), "Next question");
            terminal.typeText("Answer after replacement");
            terminal.pressEnter();
            assertEquals((await question).value, "Answer after replacement");
        } finally {
            next.dispose();
        }
    });
});

test("TUI attention belongs to its surface and completion requires current settled publication", async () => {
    for (const outcome of ["verified", "failed", "paused"] satisfies RuntimeValidationProgress["outcome"][])
        for (const replay of [false, true]) {
            await withAdapter(async ({ emit, completions, notifications, sessionId, session }) => {
                for (const notificationSurface of ["workspace", "acp", "tui"] satisfies NotificationSurface[]) {
                    session.notificationSurface = notificationSurface;
                    emit({ type: "attention_requested", reason: "agentStopped" });
                }
                assertEquals(notifications, ["agentStopped"]);
                emit({ type: "busy_changed", busy: false });
                emit({
                    type: "system_status",
                    message: "Workflow settled",
                    validationProgress: progress(outcome),
                    _meta: { replay },
                });
                await tick();
                assertEquals(completions, []);
                emit({ type: "busy_changed", busy: false });
                emit({ type: "busy_changed", busy: false });
                await tick();
                assertEquals(completions, outcome === "verified" && !replay ? [sessionId] : []);
            });
        }
    for (const replace of [false, true])
        await withAdapter(async ({ emit, completions, adapter }) => {
            emit({ type: "system_status", message: "Published", validationProgress: progress("verified") });
            if (replace) adapter.dispose();
            else emit({ type: "user_message", text: "Follow up", images: [] });
            emit({ type: "busy_changed", busy: false });
            await tick();
            assertEquals(completions, []);
        });
});

test("TUI retains repeated message IDs from different segments and removes only consumed queue entries", async () => {
    await withAdapter(async ({ emit, allText, runtime, sessionId, adapter, options }) => {
        for (const [segment, text] of [
            ["planning", "Planning request"],
            ["execution", "Execution request"],
            ["execution", "Execution request"],
        ]) {
            emit({
                type: "user_message",
                eventId: `${segment}:duplicate:user_message:0`,
                messageId: "duplicate",
                text,
                images: [],
            });
        }
        assertEquals(allText().split("Planning request").length - 1, 1);
        assertEquals(allText().split("Execution request").length - 1, 1);
        runtime.queueNextTurnMessage(sessionId, "First queued request", []);
        runtime.queueNextTurnMessage(sessionId, "Second queued request", []);
        assertStringIncludes(allText(), "First queued request");
        assertStringIncludes(allText(), "Second queued request");
        adapter.dispose();
        const next = attachTuiRuntimeAdapter(options);
        try {
            assertEquals(allText().split("First queued request").length - 1, 1);
            await runtime.dequeueLastQueuedMessage(sessionId);
            assertStringIncludes(allText(), "First queued request");
            assertEquals(allText().includes("Second queued request"), false);
        } finally {
            next.dispose();
        }
    });
});

test("TUI preserves read-tool images and hidden-tool image fallback without repeating root handoffs", async () => {
    await withAdapter(({ emit, allText, uiAPI }) => {
        const capabilities = getCapabilities();
        setCapabilities({ ...capabilities, images: null });
        try {
            const image: ImageContent = {
                type: "image",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                mimeType: "image/png",
            };
            emit({
                type: "tool_start",
                toolCallId: "image-read",
                toolName: "read",
                title: "Read diagram.png",
                kind: "read",
            });
            emit({
                type: "tool_end",
                toolCallId: "image-read",
                toolName: "read",
                title: "read",
                kind: "execute",
                output: "Read image",
                content: [image],
                details: null,
                isError: false,
                durationMs: 0,
            });
            if (!uiAPI.toggleToolOutputsExpanded) throw new Error("Expected tool-output toggle");
            uiAPI.toggleToolOutputsExpanded();
            assertStringIncludes(allText(), "[image/png");
            const before = allText().split("[image/png").length;
            emit({
                type: "tool_end",
                toolCallId: "hidden-image",
                toolName: "task_completed",
                title: "task_completed",
                kind: "execute",
                output: "",
                content: [image],
                details: null,
                isError: false,
                durationMs: 0,
            });
            assertEquals(allText().split("[image/png").length, before + 1);
            emit({ type: "agent_changed", agentName: "guide", displayName: "Guide", rootHandoff: true });
            emit({ type: "agent_changed", agentName: "guide", displayName: "Guide", rootHandoff: true });
            assertEquals(allText().split("Agent switched to Guide").length - 1, 1);
        } finally {
            setCapabilities(capabilities);
        }
    });
});
