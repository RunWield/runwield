import { nativePiSessionEvents } from "@runwield/session-runtime/host/native-session-events";
import { assertEquals } from "../../../src/testing/assertions.ts";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { Type } from "typebox";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { buildAgentSession } from "@runwield/session-runtime/host/native-session";
import { runPrompt } from "@runwield/session-runtime/host/native-agent-turns";

const { primary } = agentRegistry.ids;

function answer(tokens: number) {
    const message = fauxAssistantMessage(fauxText("Answer"));
    message.usage.input = tokens;
    message.usage.totalTokens = tokens + message.usage.output;
    return message;
}

function seedConversation(manager: SessionManager, tokens: number) {
    manager.appendMessage({ role: "user", content: "Earlier task", timestamp: Date.now() });
    manager.appendMessage(answer(tokens));
    manager.appendMessage({ role: "user", content: "Recent task", timestamp: Date.now() });
}

test("Engineer retry below 120K does not compact accumulated Agent instructions", async () => {
    await withRuntimeCommandFixture(
        "engineer-context-count-",
        async (fixture) => {
            const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
            settings.compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };
            await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
            const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
            for (const role of ["Router", "Operator", "Engineer"]) {
                manager.appendMessage({ role: "system", content: role.repeat(40_000), timestamp: Date.now() });
            }
            seedConversation(manager, 61_121);
            manager.appendMessage(fauxAssistantMessage(fauxText(""), { stopReason: "aborted" }));
            fixture.setModelResponseFactory(() => answer(61_141));
            const built = await buildAgentSession({
                agentName: "engineer",
                cwd: fixture.projectRoot,
                toolNames: [],
                sessionManager: manager,
            });
            const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
            try {
                assertEquals(built.session.model?.contextWindow, 272_000);
                assertEquals(built.session.getContextUsage()?.tokens, 61_124);
                assertEquals(
                    manager.buildSessionContext().messages.reduce((sum, message) => sum + estimateTokens(message), 0) >
                        120_000,
                    true,
                );
                await runPrompt({
                    ...built,
                    agentName: "engineer",
                    userRequest: "Retry the benchmark",
                    nativeEvents: subscriber,
                    finalSystemPrompt: built.agentDef.systemPrompt,
                });
                assertEquals(manager.getEntries().filter((entry) => entry.type === "compaction").length, 0);
            } finally {
                subscriber.unsubscribe();
                built.session.dispose();
            }
        },
        { contextWindow: 272_000 },
    );
});

const engineerCompactionCases = [
    { agentName: primary.ENGINEER, contextWindow: 272_000, threshold: 120_000, growthTokens: 8_000 },
    { agentName: primary.PLAN_ENGINEER, contextWindow: 128_000, threshold: 76_800, growthTokens: 6_400 },
    { agentName: primary.FRONTEND_ENGINEER, contextWindow: 200_000, threshold: 120_000, growthTokens: 8_000 },
    {
        agentName: primary.REVIEWER_FEEDBACK_ENGINEER,
        contextWindow: 1_000_000,
        threshold: 120_000,
        growthTokens: 8_000,
    },
];

for (const { agentName, contextWindow, threshold } of [
    ...engineerCompactionCases,
    { agentName: primary.PLANNER, contextWindow: 128_000, threshold: 76_800 },
]) {
    const isPlanner = agentName === primary.PLANNER;
    const scenario = isPlanner
        ? `admits ${threshold} tokens under Pi's configured threshold`
        : `compacts at ${threshold} tokens and admits one token below`;
    test(`${agentName} ${scenario}`, async () => {
        await withRuntimeCommandFixture(
            "engineer-compaction-threshold-",
            async (fixture) => {
                const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
                settings.compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };
                await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
                const userRequest = "Continue";
                for (const { pendingTotal, expectedCompactions } of [
                    { pendingTotal: threshold - 1, expectedCompactions: 0 },
                    { pendingTotal: threshold, expectedCompactions: isPlanner ? 0 : 1 },
                ]) {
                    const manager = SessionManager.inMemory(fixture.projectRoot);
                    // The last recorded user message adds three tokens and Continue adds two.
                    seedConversation(manager, pendingTotal - 5);
                    const built = await buildAgentSession({
                        agentName,
                        cwd: fixture.projectRoot,
                        toolNames: [],
                        sessionManager: manager,
                    });
                    const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
                    const events: string[] = [];
                    const unsubscribe = built.session.subscribe((event) => {
                        if (event.type === "compaction_start") events.push(event.reason);
                        if (event.type === "message_start" && event.message.role === "user") events.push("user");
                    });
                    try {
                        assertEquals(built.session.model?.contextWindow, contextWindow);
                        assertEquals(built.session.getContextUsage()?.tokens, pendingTotal - 2);
                        built.session.agent.streamFunction = () => {
                            const message = answer(100);
                            const stream = createAssistantMessageEventStream();
                            queueMicrotask(() => {
                                stream.push({ type: "done", reason: "stop", message });
                                stream.end(message);
                            });
                            return stream;
                        };
                        await runPrompt({
                            ...built,
                            agentName,
                            userRequest,
                            nativeEvents: subscriber,
                            finalSystemPrompt: built.agentDef.systemPrompt,
                        });
                        assertEquals(events, expectedCompactions ? ["threshold", "user"] : ["user"]);
                        assertEquals(
                            manager.getEntries().filter((entry) => entry.type === "compaction").length,
                            expectedCompactions,
                        );
                    } finally {
                        unsubscribe();
                        subscriber.unsubscribe();
                        built.session.dispose();
                    }
                }
            },
            { contextWindow },
        );
    });
}

for (const { agentName, contextWindow, threshold, growthTokens } of engineerCompactionCases) {
    test(`${agentName} compaction waits for ${growthTokens} new tokens before running again`, async () => {
        await withRuntimeCommandFixture(
            "engineer-compaction-reset-",
            async (fixture) => {
                const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
                settings.compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };
                await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
                const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
                // The first request adds two tokens to these trailing messages.
                seedConversation(manager, threshold - 5);
                const baselineTokens = threshold + 100;
                fixture.setModelResponse("Summary");
                const built = await buildAgentSession({
                    agentName,
                    cwd: fixture.projectRoot,
                    toolNames: [],
                    sessionManager: manager,
                });
                const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
                const firstEvents: string[] = [];
                const unsubscribe = built.session.subscribe((event) => {
                    if (event.type === "compaction_start") firstEvents.push(event.reason);
                    if (event.type === "message_start" && event.message.role === "user") firstEvents.push("user");
                });
                try {
                    assertEquals(built.session.model?.contextWindow, contextWindow);
                    assertEquals(built.session.getContextUsage()?.tokens, threshold - 2);
                    let responseTokens = baselineTokens;
                    built.session.agent.streamFunction = () => {
                        const message = answer(responseTokens);
                        const stream = createAssistantMessageEventStream();
                        queueMicrotask(() => {
                            stream.push({ type: "done", reason: "stop", message });
                            stream.end(message);
                        });
                        return stream;
                    };
                    for (const [userRequest, tokens, expectedCompactions] of [
                        ["Continue", baselineTokens, 1],
                        ["Continue again", baselineTokens, 1],
                        ["Review the details", baselineTokens + growthTokens - 1, 1],
                        ["Finish the review", baselineTokens + growthTokens, 2],
                    ] as const) {
                        responseTokens = tokens;
                        await runPrompt({
                            ...built,
                            agentName,
                            userRequest,
                            nativeEvents: subscriber,
                            finalSystemPrompt: built.agentDef.systemPrompt,
                        });
                        assertEquals(
                            manager.getEntries().filter((entry) => entry.type === "compaction").length,
                            expectedCompactions,
                            userRequest,
                        );
                    }
                    assertEquals(firstEvents.slice(0, 2), ["threshold", "user"]);
                } finally {
                    unsubscribe();
                    subscriber.unsubscribe();
                    built.session.dispose();
                }
            },
            { contextWindow },
        );
    });
}

test("Engineer includes the incoming prompt in the 120K threshold", async () => {
    await withRuntimeCommandFixture(
        "engineer-incoming-context-",
        async (fixture) => {
            const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
            settings.compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };
            await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
            const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
            seedConversation(manager, 61_121);
            fixture.setModelResponse("Summary and answer");
            const built = await buildAgentSession({
                agentName: "engineer",
                cwd: fixture.projectRoot,
                toolNames: [],
                sessionManager: manager,
            });
            const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
            try {
                await runPrompt({
                    ...built,
                    agentName: "engineer",
                    userRequest: "x".repeat(240_000),
                    nativeEvents: subscriber,
                    finalSystemPrompt: built.agentDef.systemPrompt,
                });
                assertEquals(manager.getEntries().filter((entry) => entry.type === "compaction").length, 1);
            } finally {
                subscriber.unsubscribe();
                built.session.dispose();
            }
        },
        { contextWindow: 272_000 },
    );
});

test("Engineer can resume while context usage is unknown after compaction", async () => {
    await withRuntimeCommandFixture(
        "engineer-unknown-context-",
        async (fixture) => {
            const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
            settings.compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };
            await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
            const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
            seedConversation(manager, 61_121);
            fixture.setModelResponse("Summary and answer");
            const built = await buildAgentSession({
                agentName: "engineer",
                cwd: fixture.projectRoot,
                toolNames: [],
                sessionManager: manager,
            });
            const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
            try {
                await built.session.compact();
                assertEquals(built.session.getContextUsage()?.tokens, null);
                await runPrompt({
                    ...built,
                    agentName: "engineer",
                    userRequest: "Continue",
                    nativeEvents: subscriber,
                    finalSystemPrompt: built.agentDef.systemPrompt,
                });
                assertEquals(manager.getEntries().filter((entry) => entry.type === "compaction").length, 1);
            } finally {
                subscriber.unsubscribe();
                built.session.dispose();
            }
        },
        { contextWindow: 272_000 },
    );
});

for (const { toolName, enabled, expectedCompactions } of [
    { toolName: "task_completed", enabled: true, expectedCompactions: 0 },
    { toolName: "other_terminal_tool", enabled: true, expectedCompactions: 1 },
    { toolName: "other_terminal_tool", enabled: false, expectedCompactions: 0 },
]) {
    test(`Pi finish-tool compaction policy for ${toolName} (automatic=${enabled})`, async () => {
        await withRuntimeCommandFixture(
            "engineer-terminal-compaction-",
            async (fixture) => {
                const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
                settings.compaction = { enabled, reserveTokens: 16_384, keepRecentTokens: 1 };
                await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
                const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
                manager.appendMessage({ role: "user", content: "Earlier task", timestamp: Date.now() });
                manager.appendMessage({ role: "user", content: "Recent task", timestamp: Date.now() });
                const toolCall = fauxAssistantMessage(fauxToolCall(toolName, {}));
                toolCall.usage.input = 120_100;
                toolCall.usage.totalTokens = 120_100 + toolCall.usage.output;
                let calls = 0;
                const built = await buildAgentSession({
                    agentName: "engineer",
                    cwd: fixture.projectRoot,
                    toolNames: [toolName],
                    sessionManager: manager,
                    customTools: [
                        {
                            name: toolName,
                            label: toolName,
                            description: "Complete the fixture turn.",
                            parameters: Type.Object({}),
                            execute: () => {
                                calls++;
                                return Promise.resolve({ content: [fauxText("Done")], details: {}, terminate: true });
                            },
                        },
                    ],
                });
                let modelCalls = 0;
                built.session.agent.streamFunction = (model) => {
                    const stream = createAssistantMessageEventStream();
                    const firstCall = modelCalls++ === 0;
                    const response = firstCall
                        ? toolCall
                        : fauxAssistantMessage(fauxText("Summary of the fixture turn."));
                    const message = { ...response, api: model.api, provider: model.provider, model: model.id };
                    queueMicrotask(() => {
                        stream.push({ type: "done", reason: firstCall ? "toolUse" : "stop", message });
                        stream.end(message);
                    });
                    return stream;
                };
                const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
                try {
                    await runPrompt({
                        ...built,
                        agentName: "engineer",
                        userRequest: "Finish the task",
                        nativeEvents: subscriber,
                        finalSystemPrompt: built.agentDef.systemPrompt,
                    });
                    assertEquals(calls, 1);
                    assertEquals(
                        manager.getEntries().filter((entry) => entry.type === "compaction").length,
                        expectedCompactions,
                    );
                    assertEquals(modelCalls > 1, expectedCompactions > 0);
                } finally {
                    subscriber.unsubscribe();
                    built.session.dispose();
                }
            },
            { contextWindow: 272_000 },
        );
    });
}
