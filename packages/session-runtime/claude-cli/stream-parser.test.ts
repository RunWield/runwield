import { deepStrictEqual as assertEquals, ok as assert, rejects as assertRejects } from "node:assert/strict";
import { readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { parseClaudeCliStream } from "./stream-parser.ts";

function streamFromText(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
}

test("Claude Code 2.1.284 captured Read stream pairs native tool progress with terminal usage", async () => {
    const captured = await fsReadFile(
        new URL("../../../test-support/fixtures/claude-2.1.284-read-tool-stream.jsonl", import.meta.url),
        "utf8",
    );
    const calls: string[] = [];
    const sources: string[] = [];
    const result = await parseClaudeCliStream(streamFromText(captured), {
        onDelta: () => {},
        onNativeToolStart: (call) => calls.push(`start:${call.callId}:${call.toolName}`),
        onNativeToolResult: (call) => calls.push(`finish:${call.callId}:${call.isError}`),
        onUsage: (observation) => sources.push(observation.sourceId),
    });
    assertEquals(calls, ["start:call_fixture_1:Read", "finish:call_fixture_1:false"]);
    assertEquals(result.metadata.externalSessionId, "session_fixture_1");
    assertEquals(result.metadata.usage.inputTokens, 4);
    assertEquals(result.metadata.usage.outputTokens, 507);
    assertEquals(result.metadata.isError, false);
    assertEquals(result.text, "Checking file.\nmint");
    assertEquals(sources.filter((source) => source === "message_fixture_1").length, 3);
    assert(sources.includes("claude_turn_total:1"));
});

interface ClaudeUsageSummary {
    sourceId: string;
    cost: number | null;
    input: number | null;
    basis: string;
}

test("Claude result identities and running cost deltas reset for each stream", async () => {
    const text = [
        {
            type: "result",
            result: "",
            usage: { input_tokens: 3, output_tokens: 4 },
            total_cost_usd: 0.25,
            modelUsage: { sonnet: { inputTokens: 3, outputTokens: 4, costUSD: 0.25 } },
        },
        {
            type: "result",
            result: "",
            usage: { input_tokens: 5, output_tokens: 6 },
            total_cost_usd: 0.75,
            modelUsage: { sonnet: { inputTokens: 8, outputTokens: 10, costUSD: 0.75 } },
        },
    ]
        .map((row) => JSON.stringify(row))
        .join("\n");
    for (let stream = 0; stream < 2; stream++) {
        const observations: ClaudeUsageSummary[] = [];
        await parseClaudeCliStream(streamFromText(text), {
            onDelta: () => {},
            onUsage: (observation) =>
                observations.push({
                    sourceId: observation.sourceId,
                    cost: observation.usage.costUsd,
                    input: observation.usage.inputTokens,
                    basis: observation.aggregationBasis,
                }),
        });
        assertEquals(observations, [
            { sourceId: "claude_turn_total:1", cost: 0.25, input: 3, basis: "turn" },
            { sourceId: "claude_model_0:1", cost: 0.25, input: 3, basis: "alternative" },
            { sourceId: "claude_turn_total:2", cost: 0.5, input: 5, basis: "turn" },
            { sourceId: "claude_model_0:2", cost: 0.75, input: 8, basis: "alternative" },
        ]);
    }
});

test("Claude CLI parser preserves plain stdout diagnostics as assistant text", async () => {
    const deltas: string[] = [];
    const result = await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible reply" }] } }),
                "I'm requesting permission to call runwield_plan_written.",
            ].join("\n"),
        ),
        { onDelta: (delta) => deltas.push(delta.text) },
    );
    assertEquals(deltas, ["visible reply", "I'm requesting permission to call runwield_plan_written."]);
    assertEquals(result.text, "visible replyI'm requesting permission to call runwield_plan_written.");
    assertEquals(result.metadata.usage.inputTokens, null);
});

test("Claude CLI parser preserves line breaks in plain assistant stdout", async () => {
    const deltas: string[] = [];
    const result = await parseClaudeCliStream(streamFromText("First line\nSecond line\nThird line"), {
        onDelta: (delta) => deltas.push(delta.text),
    });
    assertEquals(deltas, ["First line", "\nSecond line", "\nThird line"]);
    assertEquals(result.text, "First line\nSecond line\nThird line");
});

test("Claude CLI parser ignores buffered stdout after an accepted terminal signal", async () => {
    const deltas: string[] = [];
    let accepted = false;
    const result = await parseClaudeCliStream(
        streamFromText("Visible reply\npost-terminal prose\n{malformed-after-terminal"),
        {
            onDelta: (delta) => {
                deltas.push(delta.text);
                accepted = true;
            },
            isTerminalAccepted: () => accepted,
        },
    );
    assertEquals(deltas, ["Visible reply"]);
    assertEquals(result.text, "Visible reply");
    assertEquals(result.metadata.isError, false);
});

test("Claude CLI parser separates streamed assistant updates across tool calls", async () => {
    const deltas: string[] = [];
    const result = await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking." } },
                }),
                JSON.stringify({
                    type: "assistant",
                    message: {
                        content: [
                            { type: "text", text: "Checking." },
                            { type: "tool_use", name: "Bash" },
                        ],
                    },
                }),
                JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Next step." } },
                }),
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Next step." }] } }),
                JSON.stringify({ type: "result", result: "Next step." }),
            ].join("\n"),
        ),
        { onDelta: (delta) => deltas.push(delta.text) },
    );
    assertEquals(deltas.join(""), "Checking.\nNext step.");
    assertEquals(result.text, "Checking.\nNext step.");
});

test("Claude CLI parser keeps plain diagnostics around a matching final result", async () => {
    const result = await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible reply" }] } }),
                "The routing call needs your approval.",
                JSON.stringify({
                    type: "result",
                    result: "visible reply",
                    usage: { input_tokens: 1, output_tokens: 2 },
                }),
            ].join("\n"),
        ),
        { onDelta: () => undefined },
    );
    assertEquals(result.text, "visible replyThe routing call needs your approval.");
    assertEquals(result.metadata.usage.outputTokens, 2);
});

test("Claude CLI parser streams thinking and text deltas live without duplicating the final message", async () => {
    const textDeltas: string[] = [];
    const thinkingDeltas: string[] = [];
    let thinkingEndCalls = 0;
    const result = await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
                }),
                JSON.stringify({
                    type: "stream_event",
                    event: {
                        type: "content_block_delta",
                        index: 0,
                        delta: { type: "thinking_delta", thinking: "Let me " },
                    },
                }),
                JSON.stringify({
                    type: "stream_event",
                    event: {
                        type: "content_block_delta",
                        index: 0,
                        delta: { type: "thinking_delta", thinking: "check." },
                    },
                }),
                JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
                }),
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hel" } },
                }),
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } },
                }),
                JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 1 } }),
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hello" }] } }),
                JSON.stringify({ type: "result", result: "hello", usage: { input_tokens: 1, output_tokens: 2 } }),
            ].join("\n"),
        ),
        {
            onDelta: (delta) => textDeltas.push(delta.text),
            onThinkingDelta: (delta) => thinkingDeltas.push(delta.text),
            onThinkingEnd: () => {
                thinkingEndCalls += 1;
            },
        },
    );
    assertEquals(thinkingDeltas, ["Let me ", "check."]);
    assertEquals(textDeltas, ["hel", "lo"]);
    assertEquals(thinkingEndCalls, 1);
    assertEquals(result.text, "hello");
});

test("Claude CLI parser rejects final text that differs from visible stream", async () => {
    await assertRejects(
        () =>
            parseClaudeCliStream(
                streamFromText(
                    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a" }] } })}\n${JSON.stringify(
                        { type: "result", result: "b" },
                    )}\n`,
                ),
                { onDelta: () => undefined },
            ),
        /did not match/,
    );
});

test("Claude stream exposes native tool results and alternative per-model usage", async () => {
    const calls: string[] = [];
    const usage: Array<{ sourceId: string; aggregationBasis: string; inputTokens: number | null }> = [];
    await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({
                    type: "assistant",
                    message: {
                        id: "msg_1",
                        model: "claude-sonnet",
                        usage: { input_tokens: 0, output_tokens: 3 },
                        content: [
                            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/private" } },
                            {
                                type: "text",
                                text: "done",
                            },
                        ],
                    },
                }),
                JSON.stringify({
                    type: "user",
                    message: {
                        content: [
                            { type: "tool_result", tool_use_id: "toolu_1", content: "private result", is_error: false },
                        ],
                    },
                }),
                JSON.stringify({
                    type: "result",
                    result: "done",
                    total_cost_usd: 0.1,
                    usage: { input_tokens: 10, output_tokens: 5 },
                    modelUsage: { "claude-sonnet": { inputTokens: 8, outputTokens: 5, costUSD: 0.08 } },
                }),
            ].join("\n"),
        ),
        {
            onDelta: () => {},
            onNativeToolStart: (call) => calls.push(`start:${call.callId}`),
            onNativeToolResult: (result) => calls.push(`end:${result.callId}`),
            onUsage: (observation) =>
                usage.push({
                    sourceId: observation.sourceId,
                    aggregationBasis: observation.aggregationBasis,
                    inputTokens: observation.usage.inputTokens,
                }),
        },
    );
    assertEquals(calls, ["start:toolu_1", "end:toolu_1"]);
    assertEquals(
        usage.map((entry) => [entry.aggregationBasis, entry.inputTokens]),
        [
            ["alternative", 0],
            ["turn", 10],
            ["alternative", 8],
        ],
    );
});

test("Claude full thinking content precedes visible text as first response", async () => {
    const events: string[] = [];
    await parseClaudeCliStream(
        streamFromText(
            [
                JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "hidden" }] } }),
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible" }] } }),
                JSON.stringify({ type: "result", result: "visible" }),
            ].join("\n") + "\n",
        ),
        {
            onThinkingObserved: () => events.push("response"),
            onDelta: () => events.push("text"),
        },
    );
    assertEquals(events, ["response", "text"]);
});
