import { ok as assert } from "node:assert/strict";
import {
    appendFile as fsAppendFile,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { projectAggregateTranscript, type TranscriptRecord } from "@runwield/session-runtime/transcript";
import { assertEquals } from "../../assertions.ts";

const savedIdentity = { runwieldSessionId: "saved-session", currentSegmentId: "saved-segment" };
const timestamp = "2026-01-01T00:00:00.000Z";

type ProjectionPage = Pick<
    Parameters<typeof projectAggregateTranscript>[0],
    "cursorEventId" | "cursorEventOrdinal" | "limit"
>;

function jsonl(entries: TranscriptRecord[]) {
    return entries.map((entry) => JSON.stringify(entry) + "\n").join("");
}

async function createSavedTranscript(entries: TranscriptRecord[]) {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-saved-projection-"));
    const sessionDir = getRunWieldSessionDir(cwd);
    const transcriptPath = join(sessionDir, "2026-01-01T00-00-00-000Z_saved-pi.jsonl");
    const cleanup = async () => {
        await fsRm(sessionDir, { recursive: true, force: true });
        await fsRm(cwd, { recursive: true, force: true });
    };
    try {
        await fsMkdir(sessionDir, { recursive: true });
        await fsWriteFile(transcriptPath, jsonl([{ type: "session", id: "saved-pi", cwd, timestamp }, ...entries]));
        const project = (page: ProjectionPage = {}) =>
            projectAggregateTranscript({
                ...savedIdentity,
                cwd,
                segments: [
                    {
                        segmentId: savedIdentity.currentSegmentId,
                        runwieldSessionId: savedIdentity.runwieldSessionId,
                        projectId: "saved-project",
                        piSessionId: "saved-pi",
                        transcriptPath,
                        transcriptCwd: cwd,
                        kind: "execution",
                        ordinal: 0,
                    },
                ],
                ...page,
            });
        return { transcriptPath, project, cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

async function projectSavedTranscript(entries: TranscriptRecord[], page?: ProjectionPage) {
    const fixture = await createSavedTranscript(entries);
    try {
        const result = await fixture.project(page);
        if (!result.ok) throw new Error(result.message);
        return result;
    } finally {
        await fixture.cleanup();
    }
}

const savedMessages = [
    { type: "message", id: "one", message: { role: "user", content: "hello" } },
    { type: "message", id: "two", message: { role: "assistant", content: "welcome" } },
];

test("saved projection reads complete appends and retains the prior cursor", async () => {
    const fixture = await createSavedTranscript(savedMessages);
    try {
        const before = await fixture.project();
        assert(before.ok);
        assertEquals(
            before.events.map(({ type }) => type),
            ["user_message", "assistant_text_delta", "usage"],
        );
        assertEquals(before.nextCursor, "saved-segment:two:usage:0");
        await fsAppendFile(
            fixture.transcriptPath,
            jsonl([{ type: "message", id: "three", message: { role: "user", content: "later 😀" } }]),
        );
        const after = await fixture.project({
            cursorEventId: before.nextCursor,
            cursorEventOrdinal: before.nextCursorOrdinal,
        });
        assert(after.ok);
        assertEquals(after.cursorReset, false);
        assertEquals(
            after.events.map(({ eventId, text }) => ({ eventId, text })),
            [{ eventId: "saved-segment:three:user_message:0", text: "later 😀" }],
        );
    } finally {
        await fixture.cleanup();
    }
});

test("saved projection replays Agy backend status as display-only system status", async () => {
    const { events } = await projectSavedTranscript([
        {
            type: "custom",
            customType: "runwield.backend_status",
            data: {
                version: 1,
                backend: "agy-cli",
                kind: "non_zero_exit",
                message: "Antigravity CLI exited before completing the turn.",
            },
        },
        {
            type: "custom",
            id: "agy-warning",
            customType: "runwield.backend_status",
            data: {
                version: 1,
                backend: "agy-cli",
                kind: "non_zero_exit",
                afterAcceptedTerminal: true,
                message: "Late Agy host failure after accepted workflow result.",
            },
        },
        {
            type: "custom",
            customType: "runwield.backend_status",
            data: {
                version: 1,
                backend: "claude-cli",
                kind: "canceled",
                message: "Claude Code turn canceled.",
            },
        },
    ]);

    assertEquals(
        events.map((event) => event.type),
        ["system_status", "system_status", "system_status"],
    );
    assertEquals(
        events.map((event) => event.level),
        ["error", "warning", "warning"],
    );
    assertEquals(events[0].messageId!.includes("agy-cli-backend-status"), true);
    assertEquals(events[2].messageId!.includes("claude-cli-backend-status"), true);
    assertEquals(JSON.stringify(events).includes("workflow_tool_event"), false);
});

test("saved projection replays loop-guard stops without exposing fingerprints", async () => {
    const stopData = { version: 1, stoppedAt: "2026-10-16T14:00:00.000Z" };
    const { events } = await projectSavedTranscript([
        {
            type: "custom",
            id: "synthetic-loop-turn",
            customType: "runwield.loop_guard_turn",
            data: { version: 1, requestId: "synthetic-request", turnCount: 2 },
        },
        {
            type: "custom",
            id: "synthetic-loop-tool",
            customType: "runwield.loop_guard_tool",
            data: {
                version: 1,
                requestId: "synthetic-request",
                signature: "private-fingerprint",
            },
        },
        ...[
            { requestId: "cycle", reason: "repeating_tool_cycle" },
            { requestId: "budget", reason: "model_turn_limit" },
            { requestId: "historical", reason: "unknown_historical_reason" },
            { requestId: "missing" },
        ].map((data) => ({
            type: "custom",
            id: `synthetic-loop-stop-${data.requestId}`,
            customType: "runwield.loop_guard_stop",
            data: { ...stopData, ...data },
        })),
    ]);

    assertEquals(
        events.map((event) => ({ type: event.type, level: event.level, header: event.header, message: event.message })),
        [
            "Stopped this request after a tool call and result cycle repeated. Your Session is saved; send a new instruction to continue.",
            "Stopped this request after its model request limit. Your Session is saved; send a new instruction to continue.",
            "Stopped this request to prevent an unbounded tool loop.",
            "Stopped this request to prevent an unbounded tool loop.",
        ].map((message) => ({ type: "system_status", level: "warning", header: "RunWield", message })),
    );
    assertEquals(JSON.stringify(events).includes("private-fingerprint"), false);
});

test("saved projection replays CLI backend final messages as ordinary transcript text", async () => {
    const projected = await projectSavedTranscript([
        {
            type: "custom",
            id: "backend-claude",
            customType: "runwield.execution_backend",
            data: { backend: "claude-cli" },
        },
        {
            type: "message",
            id: "user-claude",
            message: { role: "user", content: [{ type: "text", text: "hi claude" }] },
        },
        { type: "model_change", id: "model-claude", provider: "claude-cli", modelId: "sonnet" },
        {
            type: "message",
            id: "assistant-claude",
            message: { role: "assistant", content: [{ type: "text", text: "stream complete" }] },
        },
        {
            type: "custom",
            id: "agent-agy",
            customType: "runwield.active_agent",
            data: { agentName: "planner" },
        },
        {
            type: "custom",
            id: "backend-agy",
            customType: "runwield.execution_backend",
            data: { backend: "agy-cli", model: "gemini-fixture" },
        },
        {
            type: "message",
            id: "user-agy",
            message: { role: "user", content: [{ type: "text", text: "hi agy" }] },
        },
        { type: "model_change", id: "model-agy", provider: "agy-cli", modelId: "gemini-fixture" },
        {
            type: "message",
            id: "assistant-agy",
            message: { role: "assistant", content: [{ type: "text", text: "agy complete" }] },
        },
    ]);
    const replayedText = projected.events.map((event) =>
        "text" in event ? event.text : "delta" in event ? event.delta : "",
    );
    assertEquals(replayedText.includes("hi claude"), true);
    assertEquals(replayedText.includes("stream complete"), true);
    assertEquals(replayedText.includes("hi agy"), true);
    assertEquals(replayedText.includes("agy complete"), true);
    assertEquals(JSON.stringify(projected.events).includes("runwield-planner-"), false);
});

for (const [label, damagedTail] of [
    ["an interrupted final line with no newline", jsonl(savedMessages.slice(0, 1)).trimEnd()],
    ["a malformed line", "{broken\n"],
] as const) {
    test(`saved projection reports ${label} without hiding damage or changing bytes`, async () => {
        const fixture = await createSavedTranscript(savedMessages);
        try {
            const original = await fsReadFile(fixture.transcriptPath, "utf8");
            await fsAppendFile(fixture.transcriptPath, damagedTail);
            const result = await fixture.project();
            assertEquals(result.ok, false);
            if (result.ok) throw new Error("Expected damaged transcript to be unavailable");
            assertEquals(result.code, "malformed_transcript");
            assertEquals(result.events, []);
            assertEquals(await fsReadFile(fixture.transcriptPath, "utf8"), original + damagedTail);
        } finally {
            await fixture.cleanup();
        }
    });
}

test("projection resolves active agent machine names to display names", async () => {
    const { events } = await projectSavedTranscript([
        {
            type: "custom",
            id: "agent",
            customType: "runwield.active_agent",
            data: { agentName: "frontend-engineer" },
        },
        {
            type: "message",
            id: "reply",
            message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
        },
    ]);
    assertEquals(events.find((event) => event.type === "assistant_text_delta")?.agentName, "Frontend Engineer");
});

test("projection emits RunWield notices only for later different active Agents", async () => {
    const { events } = await projectSavedTranscript([
        {
            type: "custom",
            id: "agent-guide",
            customType: "runwield.active_agent",
            data: { agentName: "guide", displayName: "Guide" },
        },
        {
            type: "message",
            id: "guide-reply",
            message: { role: "assistant", content: [{ type: "text", text: "Plan first." }] },
        },
        {
            type: "custom",
            id: "agent-guide-repeat",
            customType: "runwield.active_agent",
            data: { agentName: "guide", displayName: "Guide" },
        },
        {
            type: "custom",
            id: "agent-operator",
            customType: "runwield.active_agent",
            data: { agentName: "operator", displayName: "Operator" },
        },
        {
            type: "message",
            id: "operator-reply",
            message: { role: "assistant", content: [{ type: "text", text: "Operate." }] },
        },
    ]);

    assertEquals(
        events.map((event) => [
            event.type,
            event.eventId,
            event.message || event.delta || "",
            event.header || "",
            event.agentName || "",
        ]),
        [
            ["assistant_text_delta", "saved-segment:guide-reply:assistant_text_delta:0", "Plan first.", "", "Guide"],
            ["usage", "saved-segment:guide-reply:usage:0", "", "", ""],
            [
                "system_status",
                "saved-segment:agent-operator:agent_switch:0",
                "Agent switched to Operator",
                "RunWield",
                "",
            ],
            ["assistant_text_delta", "saved-segment:operator-reply:assistant_text_delta:0", "Operate.", "", "Operator"],
            ["usage", "saved-segment:operator-reply:usage:0", "", "", ""],
        ],
    );
});

test("projection ignores old notification records", async () => {
    const { snapshot: summary } = await projectSavedTranscript([
        { type: "custom", id: "agent-entry", customType: "runwield.active_agent", data: { agentName: "Ideator" } },
        { type: "custom", id: "old-alert", customType: "runwield.attention", data: { reason: "agentStopped" } },
    ]);
    assertEquals("attention" in summary, false);
    assertEquals(summary.activeAgent, "ideator");
});

test("projection summary keeps the latest valid Agy execution backend fact", async () => {
    const { snapshot: summary } = await projectSavedTranscript([
        {
            type: "custom",
            customType: "runwield.execution_backend",
            data: { backend: "agy-cli", provider: "agy-cli", model: "gemini-3.8-flash", thinkingLevel: "low" },
        },
        { type: "custom", customType: "runwield.execution_backend", data: { backend: 7, model: {} } },
        {
            type: "custom",
            customType: "runwield.execution_backend",
            data: {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-3.1-pro",
                thinkingLevel: "medium",
                effort: "high",
                backendModel: "gemini-3.1-pro-high",
            },
        },
        { type: "custom", customType: "runwield.execution_backend", data: { backend: "agy-cli" } },
        {
            type: "custom",
            customType: "runwield.execution_backend",
            data: {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-unknown",
                thinkingLevel: "medium",
                effort: "high",
                backendModel: "gemini-unknown-high",
            },
        },
        {
            type: "custom",
            customType: "runwield.execution_backend",
            data: {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-3.1-pro",
                thinkingLevel: "medium",
                effort: "low",
                backendModel: "gemini-3.1-pro-low",
            },
        },
        {
            type: "custom",
            customType: "runwield.execution_backend",
            data: {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-3.1-pro",
                thinkingLevel: "medium",
                effort: "high",
                backendModel: "gemini-3.1-pro-low",
            },
        },
    ]);

    assertEquals(summary.executionBackend, {
        backend: "agy-cli",
        provider: "agy-cli",
        model: "gemini-3.1-pro",
        thinkingLevel: "medium",
        effort: "high",
        backendModel: "gemini-3.1-pro-high",
    });
});

test("Agy replay excludes incomplete, base-only, conflicting and invalid new-family facts", async () => {
    const valid = {
        backend: "agy-cli",
        provider: "agy-cli",
        model: "gemini-4-hydrogen",
        thinkingLevel: "xhigh",
        effort: "xhigh",
        backendModel: "gemini-4-hydrogen-xhigh",
    };
    for (const data of [
        { ...valid, provider: "" },
        { ...valid, thinkingLevel: "" },
        { ...valid, thinkingLevel: "invalid" },
        { ...valid, thinkingLevel: undefined },
        { ...valid, effort: "" },
        { ...valid, effort: "high" },
        { ...valid, effort: "high", backendModel: "gemini-4-hydrogen-high" },
        { ...valid, thinkingLevel: "medium", effort: "low", backendModel: "gemini-4-hydrogen-low" },
        { ...valid, model: "gemini-4-carbon", backendModel: "gemini-4-carbon-xhigh" },
        { ...valid, backendModel: "gemini-4-hydrogen" },
        { ...valid, backendModel: "gemini-4-hydrogen-high" },
        { ...valid, backendModel: "gemini-4-carbon-xhigh" },
        { ...valid, model: "claude-opus-5-5" },
    ]) {
        assertEquals(
            (await projectSavedTranscript([{ type: "custom", customType: "runwield.execution_backend", data }]))
                .snapshot.executionBackend,
            null,
        );
    }
});

test("Agy replay excludes incomplete, base-only, conflicting and invalid Neon facts", async () => {
    const valid = {
        backend: "agy-cli",
        provider: "agy-cli",
        model: "gemini-4-neon",
        thinkingLevel: "xhigh",
        effort: "xhigh",
        backendModel: "gemini-4-neon-xhigh",
    };
    for (const data of [
        { ...valid, provider: "" },
        { ...valid, thinkingLevel: "" },
        { ...valid, thinkingLevel: "invalid" },
        { ...valid, thinkingLevel: undefined },
        { ...valid, effort: "" },
        { ...valid, effort: "high" },
        { ...valid, effort: "high", backendModel: "gemini-4-neon-high" },
        { ...valid, thinkingLevel: "medium", effort: "low", backendModel: "gemini-4-neon-low" },
        { ...valid, model: "gemini-4-carbon", backendModel: "gemini-4-carbon-xhigh" },
        { ...valid, backendModel: "gemini-4-neon" },
        { ...valid, backendModel: "gemini-4-neon-high" },
        { ...valid, backendModel: "gemini-4-carbon-xhigh" },
        { ...valid, model: "claude-opus-5-5" },
    ]) {
        assertEquals(
            (await projectSavedTranscript([{ type: "custom", customType: "runwield.execution_backend", data }]))
                .snapshot.executionBackend,
            null,
        );
    }
});

for (const effort of ["low", "medium", "high", "xhigh"]) {
    test(`Agy replay accepts verified Neon ${effort} facts`, async () => {
        const data = {
            backend: "agy-cli",
            provider: "agy-cli",
            model: "gemini-4-neon",
            thinkingLevel: effort,
            effort,
            backendModel: `gemini-4-neon-${effort}`,
        };
        assertEquals(
            (await projectSavedTranscript([{ type: "custom", customType: "runwield.execution_backend", data }]))
                .snapshot.executionBackend,
            data,
        );
    });
}

test("saved projection restarts when the requested cursor is no longer present", async () => {
    const result = await projectSavedTranscript(savedMessages, { cursorEventId: "missing", limit: 1 });
    assertEquals(result.cursorReset, true);
    assertEquals(
        result.events.map(({ eventId }) => eventId),
        ["saved-segment:one:user_message:0"],
    );
    assertEquals(result.complete, false);
});

test("saved projection resumes after a matching cursor and restarts on a wrong ordinal", async () => {
    const cursorEventId = "saved-segment:two:assistant_text_delta:0";
    const wrong = await projectSavedTranscript(savedMessages, { cursorEventId, cursorEventOrdinal: 0, limit: 1 });
    assertEquals(wrong.cursorReset, true);
    assertEquals(
        wrong.events.map(({ eventId }) => eventId),
        ["saved-segment:one:user_message:0"],
    );
    const correct = await projectSavedTranscript(savedMessages, { cursorEventId, cursorEventOrdinal: 1 });
    assertEquals(correct.cursorReset, false);
    assertEquals(
        correct.events.map(({ eventId }) => eventId),
        ["saved-segment:two:usage:0"],
    );
    assertEquals(correct.nextCursorOrdinal, 2);
    assertEquals(correct.complete, true);
});

test("saved projection replays Claude backend failure entries as display-only status", async () => {
    const entries = [
        { type: "custom", id: "active", customType: "runwield.active_agent", data: { agentName: "Engineer" } },
        {
            type: "custom",
            id: "backend-failure",
            customType: "runwield.backend_status",
            data: {
                version: 1,
                backend: "claude-cli",
                kind: "auth_failed",
                exitCode: 1,
                message: "Claude Code authentication failed. Sign in to Claude Code, then retry this turn.",
            },
        },
        {
            type: "custom",
            id: "backend-canceled",
            customType: "runwield.backend_status",
            data: {
                version: 1,
                backend: "claude-cli",
                kind: "canceled",
                exitCode: null,
                message: "Claude Code turn canceled.",
            },
        },
    ];
    const { events, snapshot } = await projectSavedTranscript(entries);
    assertEquals(
        events.map((event) => ({ type: event.type, level: event.level, messageId: event.messageId })),
        [
            { type: "system_status", level: "error", messageId: "saved-segment:backend-failure" },
            { type: "system_status", level: "warning", messageId: "saved-segment:backend-canceled" },
        ],
    );
    assertEquals(events[0].message, "Claude Code authentication failed. Sign in to Claude Code, then retry this turn.");
    assertEquals(snapshot.activeAgent, "engineer");
    assertEquals(snapshot.workflowContext, null);
    assertEquals(snapshot.planAssociations, []);
});

test("saved projection exposes Plan Associations and ignores legacy planName-only context", async () => {
    const association = {
        planId: "plan-1",
        planName: "example-plan",
        purpose: "planning",
        segmentId: savedIdentity.currentSegmentId,
        segmentKind: "execution",
        recordedAt: "2026-01-01T00:00:00.000Z",
    };
    const { snapshot: summary } = await projectSavedTranscript([
        { type: "custom", customType: "runwield.workflow_context", data: { planName: "example-plan" } },
        { type: "custom", customType: "runwield.plan_association", data: association },
    ]);

    assertEquals(summary.workflowContext, { planName: "example-plan" });
    assertEquals(summary.planAssociations, [association]);
    assertEquals(
        (
            await projectSavedTranscript([
                { type: "custom", customType: "runwield.workflow_context", data: { planName: "example-plan" } },
            ])
        ).snapshot.planAssociations,
        [],
    );
});

test("saved projection exposes only the latest valid tutorial context", async () => {
    const first = {
        version: 1,
        guidanceEnabled: true,
        shownExplanationIds: ["welcome", "welcome"],
        recapShown: false,
        planId: null,
    };
    const disabled = { ...first, guidanceEnabled: false, shownExplanationIds: ["welcome", "plans"] };
    const { snapshot: summary } = await projectSavedTranscript([
        { type: "custom", customType: "runwield.tutorial_context", data: first },
        { type: "custom", customType: "runwield.tutorial_context", data: disabled },
    ]);
    assertEquals(summary.tutorialContext, disabled);
    assertEquals(
        (
            await projectSavedTranscript([
                { type: "custom", customType: "runwield.tutorial_context", data: first },
                { type: "custom", customType: "runwield.tutorial_context", data: { ...first, version: 2 } },
            ])
        ).snapshot.tutorialContext,
        null,
    );
});

test("accepted workflow transitions replay their result even when the tool stopped its own turn", async () => {
    const entries = [
        {
            type: "message",
            id: "call",
            message: {
                role: "assistant",
                content: [
                    {
                        type: "toolCall",
                        id: "completed-1",
                        name: "task_completed",
                        arguments: { message: "Attempted" },
                    },
                ],
            },
        },
        {
            type: "custom",
            id: "accepted",
            customType: "runwield.workflow_tool_event",
            data: {
                state: "accepted",
                kind: "task_completed",
                toolCallId: "completed-1",
                payload: { outcome: "task_completed", message: "Delivered and verified." },
            },
        },
    ];
    for (const withProviderResult of [false, true]) {
        const { events } = await projectSavedTranscript(
            withProviderResult
                ? [
                      ...entries,
                      {
                          type: "message",
                          id: "result",
                          message: {
                              role: "toolResult",
                              toolName: "task_completed",
                              toolCallId: "completed-1",
                              content: [{ type: "text", text: "Delivered and verified." }],
                              details: { outcome: "task_completed", message: "Delivered and verified." },
                          },
                      },
                  ]
                : entries,
        );
        assertEquals(events.filter((event) => event.type === "tool_end").length, 1);
        assertEquals(events.filter((event) => event.workflowMessage === "task_completed").length, 1);
        assertEquals(events.find((event) => event.workflowMessage === "task_completed")?.toolCallId, "completed-1");
        assertEquals(events.find((event) => event.type === "tool_end")?.isError, false);
    }
    assertEquals(
        (await projectSavedTranscript(entries.slice(0, 1))).events.some((event) => event.type === "tool_end"),
        false,
    );
    const { events: triage } = await projectSavedTranscript([
        {
            type: "custom",
            id: "triage",
            customType: "runwield.workflow_tool_event",
            data: {
                state: "accepted",
                kind: "triage_report",
                toolCallId: "triage-1",
                payload: { routingIntent: "QUICK_FIX", complexity: "LOW", summary: "Fix the broken image send." },
            },
        },
    ]);
    assertEquals(triage[0].type, "tool_end");
    assertEquals(triage[0].toolName, "triage_report");
    const details = triage[0].details;
    assertEquals(details && "summary" in details ? details.summary : undefined, "Fix the broken image send.");
});

test("Session replay preserves images and every text block as one user message", async () => {
    const { events } = await projectSavedTranscript([
        {
            type: "message",
            id: "mixed",
            message: {
                role: "user",
                content: [
                    { type: "text", text: "Look at this" },
                    { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
                    { type: "text", text: "and explain it." },
                ],
            },
        },
        {
            type: "message",
            id: "image-only",
            message: {
                role: "user",
                content: [{ type: "image", data: "b3RoZXI=", mimeType: "image/jpeg" }],
            },
        },
    ]);
    assertEquals(
        events.map((event) => ({ type: event.type, text: event.text, images: event.images })),
        [
            {
                type: "user_message",
                text: "Look at this\nand explain it.",
                images: [{ base64: "aW1hZ2U=", mimeType: "image/png" }],
            },
            { type: "user_message", text: "", images: [{ base64: "b3RoZXI=", mimeType: "image/jpeg" }] },
        ],
    );
});
