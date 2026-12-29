import type { ToolResult } from "@runwield/pi-ai/turn";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { deepStrictEqual, match } from "node:assert/strict";
import { HostedSession } from "@runwield/session-runtime/host";
import { nativePiSessionEvents } from "@runwield/session-runtime/host/native-session-events";
import { createSessionRuntimeEvent } from "@runwield/session-runtime/events";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { createReadPlanTool } from "./native-tools/read-plan.ts";

import type {
    AgentSession,
    AgentSessionEvent,
    AgentSessionEventListener,
    CompactionResult,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, AssistantMessageEvent, TextContent, Usage } from "@earendil-works/pi-ai";
import type {
    RuntimeAssistantThinkingDeltaEvent,
    RuntimeToolEndEvent,
    RuntimeToolIdentity,
    SessionRuntimeEvent,
} from "@runwield/session-runtime/events";

interface SubscriberMessageFixture extends Omit<Partial<AssistantMessage>, "usage"> {
    id?: string;
    usage?: Partial<Usage>;
}

type SubscriberDeltaFixture = Pick<
    Extract<AssistantMessageEvent, Record<"type", "thinking_delta" | "text_delta">>,
    "type" | "delta"
>;

interface SubscriberToolResultFixture {
    content: (Pick<TextContent, "text"> | ToolResult["content"][number])[];
    details?: { planTitle: string };
}

interface SubscriberEventPayload {
    turnId?: string;
    message?: SubscriberMessageFixture;
    assistantMessageEvent?: SubscriberDeltaFixture;
    partialResult?: SubscriberToolResultFixture;
    result?: SubscriberToolResultFixture | Pick<CompactionResult, "tokensBefore">;
}

type SubscriberFixtureFields<TEvent extends AgentSessionEvent> = TEvent extends AgentSessionEvent
    ? Partial<Omit<TEvent, keyof SubscriberEventPayload>>
    : never;

type SubscriberEventFixture = SubscriberFixtureFields<AgentSessionEvent> &
    SubscriberEventPayload &
    Pick<AgentSessionEvent, "type">;

type ObservedSubscriberEvent = SessionRuntimeEvent &
    Partial<
        RuntimeToolIdentity &
            ToolResult &
            Pick<RuntimeToolEndEvent, "durationMs"> &
            Pick<RuntimeAssistantThinkingDeltaEvent, "messageId">
    >;

function makeSubscribableSession() {
    let subscriber: AgentSessionEventListener | null = null;
    let unsubscribed = false;
    return {
        session: {
            subscribe(fn: AgentSessionEventListener) {
                subscriber = fn;
                return () => {
                    unsubscribed = true;
                    subscriber = null;
                };
            },
        } as AgentSession,
        emit(event: SubscriberEventFixture) {
            if (!subscriber) throw new Error("no subscriber registered");
            subscriber(event as AgentSessionEvent);
        },
        unsubscribed: () => unsubscribed,
    };
}

function makeRuntimeHarness(id: string) {
    const hostedSession = new HostedSession({ id, cwd: tmpdir() });
    const events: ObservedSubscriberEvent[] = [];
    hostedSession.setEventSink({
        emit: (event: Parameters<typeof createSessionRuntimeEvent>[1]) =>
            events.push(createSessionRuntimeEvent(id, event)),
    });
    return { hostedSession, events };
}

const agent = { name: "tester", displayName: "Tester" };

test("explicit isolated-step cancellation does not erase the validation panel with a terminal error", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("completed-step-cancellation");
    const cancellation = new AbortController();
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });
    state.resetTurn(cancellation.signal);
    cancellation.abort();
    emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "The signal has been aborted" },
    });
    emit({ type: "turn_end" });
    deepStrictEqual(events.filter((event) => event.type === "terminal_error").length, 0);
    deepStrictEqual(events.filter((event) => event.type === "turn_end").length, 1);
    state.unsubscribe();
});

test("aborted signal assistant errors stay hidden when Esc already reported cancellation", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("agent-cancellation-abort-error");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });

    emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "The signal has been aborted" },
    });
    emit({ type: "turn_end" });

    deepStrictEqual(events.filter((event) => event.type === "terminal_error").length, 0);
    deepStrictEqual(events.filter((event) => event.type === "turn_end").length, 1);
    state.unsubscribe();
});

test("session subscriber emits thinking, message, status, error, usage, and lifecycle events only", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("subscriber-streams");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });

    emit({ type: "turn_start", turnId: "turn-known" });
    emit({ type: "message_start", message: { id: "assistant-known", role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "think 1" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "think 2" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer 1" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer 2" } });
    emit({
        type: "message_end",
        message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "model exploded",
            usage: { input: 12, output: 4 },
        },
    });
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, errorMessage: "retry", delayMs: 10 });
    emit({ type: "auto_retry_end", success: false, attempt: 2, finalError: "still failed" });
    emit({ type: "compaction_start", reason: "overflow" });
    emit({ type: "compaction_end", reason: "overflow", result: { tokensBefore: 1000 } });
    emit({ type: "turn_end" });

    const thinking = events.filter((event) => event.type === "assistant_thinking_delta");
    const text = events.filter((event) => event.type === "assistant_text_delta");
    deepStrictEqual(thinking.length, 2);
    deepStrictEqual(thinking[0].messageId, thinking[1].messageId);
    match(thinking[0].messageId, /^turn-known:thinking:/);
    deepStrictEqual(events.filter((event) => event.type === "assistant_thinking_end").length, 1);
    deepStrictEqual(
        text.map((event) => event.delta),
        ["answer 1", "answer 2"],
    );
    deepStrictEqual(
        text.every((event) => event.messageId === "assistant-known"),
        true,
    );
    deepStrictEqual(
        text.every((event) => event.agentName === "Tester" && event.messageKind === "assistant"),
        true,
    );
    deepStrictEqual(events.find((event) => event.type === "usage")?.usage, {
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
    });
    deepStrictEqual(events.filter((event) => event.type === "terminal_error").length, 1);
    deepStrictEqual(events.filter((event) => event.type === "system_status").length, 4);
    deepStrictEqual(events.filter((event) => event.type === "turn_start").length, 1);
    deepStrictEqual(events.filter((event) => event.type === "turn_end").length, 1);
    state.endTurn();
    deepStrictEqual(events.filter((event) => event.type === "assistant_thinking_end").length, 1);
});

test("write_plan tool start ends active thinking before waiting for review", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("subscriber-plan-written-thinking");
    nativePiSessionEvents.attach({ session, agent, hostedSession });

    emit({ type: "turn_start", turnId: "plan-turn" });
    emit({ type: "message_start", message: { id: "assistant-plan", role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "reviewing" } });
    emit({
        type: "tool_execution_start",
        toolCallId: "tool-plan",
        toolName: "write_plan",
        args: { id: "p", mode: "review" },
    });

    deepStrictEqual(
        events.map((event) => event.type),
        ["turn_start", "assistant_thinking_delta", "assistant_thinking_end", "attention_requested", "tool_start"],
    );
    deepStrictEqual(events[2].messageId, events[1].messageId);
});

test("session subscriber maps one Pi tool lifecycle to one runtime tool lifecycle", () => {
    const { session, emit, unsubscribed } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("subscriber-tools");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });

    emit({ type: "turn_start", turnId: "tool-turn" });
    emit({
        type: "tool_execution_start",
        toolCallId: "tool-1",
        parentToolCallId: "parent-call",
        toolName: "bash",
        args: { command: "echo hi" },
    });
    emit({
        type: "tool_execution_update",
        toolCallId: "tool-1",
        parentToolCallId: "parent-call",
        toolName: "bash",
        partialResult: { content: [{ text: "hi" }] },
    });
    emit({
        type: "tool_execution_end",
        toolCallId: "tool-1",
        parentToolCallId: "parent-call",
        toolName: "bash",
        isError: false,
        result: { content: [{ text: "hi\n" }] },
    });
    emit({ type: "tool_execution_start", toolCallId: "tool-read", toolName: "read_plan", args: { id: "p" } });
    emit({
        type: "tool_execution_start",
        toolCallId: "tool-draft",
        toolName: "write_plan",
        args: { id: "p", name: "draft" },
    });
    emit({
        type: "tool_execution_start",
        toolCallId: "tool-2",
        toolName: "write_plan",
        args: { id: "p", mode: "review" },
    });
    emit({ type: "tool_execution_start", toolCallId: "tool-3", toolName: "user_interview", args: {} });
    emit({ type: "tool_execution_end", toolCallId: "tool-read", toolName: "read_plan", isError: true });
    emit({
        type: "tool_execution_end",
        toolCallId: "tool-draft",
        toolName: "write_plan",
        result: { content: [], details: { planTitle: "Save this work" } },
    });
    emit({
        type: "tool_execution_update",
        toolCallId: "tool-2",
        toolName: "write_plan",
        args: {},
        partialResult: { content: [], details: { planTitle: "Review this work" } },
    });
    emit({
        type: "tool_execution_end",
        toolCallId: "tool-2",
        toolName: "write_plan",
        result: { content: [], details: { planTitle: "Review this work" } },
    });

    const toolEvents = events.filter((event) => event.type.startsWith("tool_"));
    deepStrictEqual(
        toolEvents.map((event) => event.type),
        [
            "tool_start",
            "tool_update",
            "tool_end",
            "tool_start",
            "tool_start",
            "tool_start",
            "tool_start",
            "tool_end",
            "tool_end",
            "tool_update",
            "tool_end",
        ],
    );
    deepStrictEqual(
        toolEvents
            .filter((event) => event.type === "tool_start" || event.type === "tool_update" || event.type === "tool_end")
            .slice(0, 3)
            .map((event) => [
                event.turnId,
                event.toolCallId,
                "parentToolCallId" in event ? event.parentToolCallId : undefined,
            ]),
        [
            ["tool-turn", "tool-1", "parent-call"],
            ["tool-turn", "tool-1", "parent-call"],
            ["tool-turn", "tool-1", "parent-call"],
        ],
    );
    deepStrictEqual(toolEvents[0].title, "$ echo hi");
    deepStrictEqual(toolEvents[0].kind, "execute");
    deepStrictEqual(toolEvents[1].output, "hi");
    deepStrictEqual(toolEvents[1].content, [{ type: "text", text: "hi" }]);
    deepStrictEqual(toolEvents[1].details, null);
    deepStrictEqual(toolEvents[2].output, "hi\n");
    deepStrictEqual(toolEvents[2].title, "$ echo hi");
    deepStrictEqual(toolEvents[2].kind, "execute");
    deepStrictEqual(typeof toolEvents[2].durationMs, "number");
    deepStrictEqual(
        events.filter((event) => event.type === "attention_requested").map((event) => event.reason),
        ["planWritten", "userInterview"],
    );
    deepStrictEqual(
        toolEvents.slice(3, 6).map(({ title }) => title),
        ["Read Plan: p", "Save Plan draft: draft", "Review Plan: p"],
    );
    deepStrictEqual(
        toolEvents.slice(7).map(({ title }) => title),
        [
            "Read Plan: p",
            "Save Plan draft: Save this work",
            "Review Plan: Review this work",
            "Review Plan: Review this work",
        ],
    );
    deepStrictEqual(state.drainInvokedToolNames(), ["bash", "read_plan", "write_plan", "write_plan", "user_interview"]);
    state.unsubscribe();
    deepStrictEqual(unsubscribed(), true);
});

test("CORE-TUI-PLAN-BLOCK-1: read_plan TOOL_END title uses the Plan title", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "runwield-plan-title-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const { plans } = openPlanStore(await projects.open(cwd));
    const plan = await plans.write({ name: "show-plan-titles", body: "# Show Plan titles\n\nRead this Plan." });
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("subscriber-read-plan");
    const { unsubscribe } = nativePiSessionEvents.attach({ session, agent, hostedSession });
    t.after(unsubscribe);

    const toolCallId = "read-title";
    const args = { id: plan.id };
    emit({ type: "tool_execution_start", toolCallId, toolName: "read_plan", args });
    const result = await createReadPlanTool(cwd).execute(
        toolCallId,
        args,
        undefined,
        undefined,
        {} as ExtensionToolContext,
    );
    emit({ type: "tool_execution_end", toolCallId, toolName: "read_plan", result });

    deepStrictEqual(events.find((event) => event.type === "tool_end")?.title, "Read Plan: Show Plan titles");
});

test("delegated child messages remain visible on the parent HostedSession event surface", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("subscriber-delegated");
    const state = nativePiSessionEvents.attach({
        session,
        agent: { name: "delegated", displayName: "Delegated Agent" },
        hostedSession,
    });

    emit({ type: "turn_start", turnId: "delegated-turn" });
    emit({ type: "message_start", message: { id: "delegated-message", role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "child handoff" } });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: {} } });
    emit({ type: "turn_end" });

    const textEvent = events.find((event) => event.type === "assistant_text_delta");
    deepStrictEqual(textEvent?.delta, "child handoff");
    deepStrictEqual(textEvent?.agentName, "Delegated Agent");
    deepStrictEqual(
        events.some((event) => event.type === "turn_start"),
        true,
    );
    deepStrictEqual(
        events.some((event) => event.type === "turn_end"),
        true,
    );
    state.unsubscribe();
});

test("session subscriber tracks tool names and writes debug stream logs without a HostedSession", async (context) => {
    const { session, emit, unsubscribed } = makeSubscribableSession();
    const directory = await mkdtemp(join(tmpdir(), "runwield-subscriber-log-test-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const debugLogPath = join(directory, "nested", "session.log");
    const state = nativePiSessionEvents.attach({ session, agent, debugLogPath });
    state.resetTurn();
    try {
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thinking live" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "writing live" } });
        emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "echo hi" } });
        emit({
            type: "tool_execution_update",
            toolCallId: "tool-1",
            toolName: "bash",
            partialResult: { content: [{ text: "partial" }] },
        });
        emit({
            type: "tool_execution_end",
            toolCallId: "tool-1",
            toolName: "bash",
            isError: false,
            result: { content: [{ text: "finished" }] },
        });
        state.endTurn();
        deepStrictEqual(state.drainInvokedToolNames(), ["bash"]);
        deepStrictEqual(state.drainInvokedToolNames(), []);
        const log = await readFile(debugLogPath, "utf8");
        match(log, /Event: MESSAGE START/);
        match(log, /thinking live/);
        match(log, /writing live/);
        match(log, /Event: TOOL START[\s\S]+echo hi/);
        match(log, /Event: TOOL UPDATE[\s\S]+partial/);
        match(log, /Event: TOOL END[\s\S]+finished/);
    } finally {
        state.unsubscribe();
    }
    deepStrictEqual(unsubscribed(), true);
});

test("provider notices use shared safe language while retaining diagnostic evidence", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("provider-notices");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Unexpected EOF" } });
    emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: "Network error: Unexpected EOF",
    });
    emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: "Network error: Unexpected EOF" });
    emit({
        type: "summarization_retry_scheduled",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 4000,
        errorMessage: "Unexpected EOF",
    });
    emit({ type: "summarization_retry_finished" });
    emit({ type: "compaction_end", reason: "overflow", errorMessage: "503 <html>secret</html>" });
    deepStrictEqual(
        events.filter((event) => event.type === "terminal_error").map((event) => [event.message, event.error]),
        [["The model service stopped responding before the reply was complete.", "Unexpected EOF"]],
    );
    deepStrictEqual(
        events.filter((event) => event.type === "system_status").map((event) => event.message),
        [
            "The model service stopped responding before the reply was complete. Retrying in 2 seconds (1 of 3).",
            "The model service stopped responding before the reply was complete. 3 retries were completed. You can try again.",
            "The model service stopped responding before the reply was complete. Retrying summary in 4 seconds (2 of 3).",
            "Auto-compaction failed: The model service is temporarily unavailable.",
        ],
    );
    state.unsubscribe();
});

test("cancelled retry emits no provider failure or exhaustion notice", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("cancelled-provider-retry");
    const controller = new AbortController();
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });
    state.resetTurn(controller.signal);
    controller.abort();
    emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Unexpected EOF" } });
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Unexpected EOF" });
    emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
    emit({
        type: "summarization_retry_scheduled",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: "Unexpected EOF",
    });
    deepStrictEqual(
        events.filter((event) => event.type === "terminal_error" || event.type === "system_status"),
        [],
    );
    state.unsubscribe();
});

test("a permanent final error gives its action instead of suggesting another unchanged retry", () => {
    const { session, emit } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("provider-permanent-after-retry");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });
    emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "401 Unauthorized" });
    deepStrictEqual(
        events.filter((event) => event.type === "system_status").map((event) => event.message),
        [
            "The model service could not verify your access. Check your sign-in or API credentials. 1 retry was completed.",
        ],
    );
    state.unsubscribe();
});

test("one native subscription closes cancelled thinking and correlates the next prompt independently", () => {
    const { session, emit, unsubscribed } = makeSubscribableSession();
    const { hostedSession, events } = makeRuntimeHarness("reusable-root");
    const state = nativePiSessionEvents.attach({ session, agent, hostedSession });
    const cancellation = new AbortController();

    state.resetTurn(cancellation.signal);
    emit({ type: "compaction_start", reason: "threshold" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "pending thought" } });
    emit({ type: "tool_execution_start", toolCallId: "call", toolName: "bash", args: {} });
    cancellation.abort();
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 1, errorMessage: "Unexpected EOF" });
    state.endTurn();
    state.endTurn();

    const firstTurn = events.find((event) => event.type === "turn_start");
    const firstThinking = events.find((event) => event.type === "assistant_thinking_delta");
    const thinkingEnds = events.filter((event) => event.type === "assistant_thinking_end");
    deepStrictEqual(events[0].type, "system_status");
    deepStrictEqual(typeof events[0].turnId, "string");
    deepStrictEqual(thinkingEnds.length, 1);
    deepStrictEqual(thinkingEnds[0].turnId, firstTurn?.turnId);
    deepStrictEqual(thinkingEnds[0].messageId, firstThinking?.messageId);
    deepStrictEqual(events.filter((event) => event.type === "system_status").length, 1);

    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 1, errorMessage: "Unexpected EOF" });
    deepStrictEqual(events.filter((event) => event.type === "system_status").length, 2);

    state.resetTurn();
    deepStrictEqual(state.drainInvokedToolNames(), []);
    emit({ type: "turn_start", turnId: "next" });
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "new reply" } });
    emit({ type: "turn_end" });
    state.endTurn();

    const reply = events.find((event) => event.type === "assistant_text_delta");
    deepStrictEqual(reply?.turnId, "next");
    deepStrictEqual(reply?.messageId, "next:assistant:1");
    deepStrictEqual(events.at(-1)?.type, "turn_end");
    deepStrictEqual(events.at(-1)?.turnId, "next");
    state.unsubscribe();
    deepStrictEqual(unsubscribed(), true);
});
