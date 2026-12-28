import { test } from "node:test";
import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { mkdir, writeFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    fauxAssistantMessage,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { SessionManager, defineTool, type AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { toolRegistry } from "@runwield/tools";
import {
    withRuntimeCommandFixture,
    type RuntimeCommandFixture,
} from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { agentRegistry } from "@runwield/agents";
import { buildAgentSession, composeClaudeCliBridgedTools } from "@runwield/session-runtime/host/native-session";
import { HostedSession } from "@runwield/session-runtime/host";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost } from "../pi-ai/mcp/integration-fixture.ts";

async function script(fixture: RuntimeCommandFixture, session: AgentSession, code: string) {
    const id = crypto.randomUUID();
    fixture.setModelMessages([
        fauxAssistantMessage(fauxToolCall("codemode", { code }, { id })),
        fauxAssistantMessage("Done"),
    ]);
    await session.prompt("Run the requested script.");
    const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolCallId === id);
    ok(result?.role === "toolResult", "real agent loop produced codemode result");
    return {
        result,
        text: result.content
            .filter((item) => item.type === "text")
            .map((item) => item.text)
            .join("\n"),
    };
}

test("Pi roots execute parallel authorized tools and report canonical nested activity", async () => {
    await withRuntimeCommandFixture("codemode-parallel-", async (f) => {
        await writeFile(join(f.projectRoot, "left.txt"), "20");
        await writeFile(join(f.projectRoot, "right.txt"), "22");
        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        const nested: string[] = [];
        session.subscribe((event) => {
            if (event.type === "tool_execution_start" && event.parentToolCallId) nested.push(event.toolName);
        });
        try {
            ok(session.getActiveToolNames().includes("codemode"));
            const { text, result } = await script(
                f,
                session,
                'const values = await Promise.all([tools.read({path:"left.txt"}), tools.read({path:"right.txt"})]); text(values.map(Number).reduce((a,b)=>a+b,0));',
            );
            equal(result.isError, false);
            match(text, /\b42\b/);
            deepEqual(nested, ["read", "read"]);
        } finally {
            session.dispose();
        }
    });
});

test("restricted codemode discovery cannot recover writes, shell, or workflow decisions", async () => {
    await withRuntimeCommandFixture("codemode-policy-", async (f) => {
        const { session } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            toolNames: ["read", "codemode"],
        });
        try {
            const discovered = await script(f, session, "text(ALL_TOOLS.map(t=>t.name));");
            ok(!discovered.text.includes('"write"'));
            ok(!discovered.text.includes('"bash"'));
            const rejected = await script(f, session, 'await tools.write({path:"forbidden.txt",content:"bad"});');
            equal(rejected.result.isError, true);
            await rejects(stat(join(f.projectRoot, "forbidden.txt")));
            const shell = await script(f, session, 'await tools.bash({command:"touch forbidden.txt"});');
            equal(shell.result.isError, true);
            await rejects(stat(join(f.projectRoot, "forbidden.txt")));
        } finally {
            session.dispose();
        }
        const root = await buildAgentSession({ agentName: "router", cwd: f.projectRoot });
        try {
            ok(root.session.getActiveToolNames().includes("triage_report"));
            ok(!root.session.getCallableToolNames().includes("triage_report"));
            equal(
                (
                    await script(
                        f,
                        root.session,
                        'await tools.triage_report({routingIntent:"QUICK_FIX", complexity:"LOW", summary:"blocked"});',
                    )
                ).result.isError,
                true,
            );
        } finally {
            root.session.dispose();
        }
        const plannerHost = new HostedSession({ id: "codemode-planner", cwd: f.projectRoot });
        const planner = await buildAgentSession({
            agentName: "planner",
            cwd: f.projectRoot,
            hostedSession: plannerHost,
        });
        try {
            ok(planner.session.getActiveToolNames().includes("read_plan"));
            ok(planner.session.getCallableToolNames().includes("read_plan"));
            ok(planner.session.getActiveToolNames().includes("write_plan"));
            ok(!planner.session.getCallableToolNames().includes("write_plan"));
        } finally {
            planner.session.dispose();
        }
    });
});

test("successful stores follow resumed Session branches; failed writes and partial output stay honest", async () => {
    await withRuntimeCommandFixture("codemode-store-", async (f) => {
        const manager = SessionManager.create(f.projectRoot, join(f.homeDir, "sessions"));
        const before = manager.appendCustomEntry("before-store", {});
        let { session } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            sessionManager: manager,
        });
        try {
            equal((await script(f, session, 'store("answer",42); text("stored");')).result.isError, false);
            const failed = await script(
                f,
                session,
                'store("failed",true); text("partial"); throw new Error("expected failure");',
            );
            equal(failed.result.isError, true);
            match(failed.text, /partial[\s\S]*expected failure/);
            const path = manager.getSessionFile();
            ok(path);
            session.dispose();
            const resumed = SessionManager.open(path);
            ({ session } = await buildAgentSession({
                agentName: "engineer",
                cwd: f.projectRoot,
                sessionManager: resumed,
            }));
            match(
                (await script(f, session, 'text({answer:load("answer"), failed:load("failed") ?? null});')).text,
                /"answer":42,"failed":null/,
            );
            session.dispose();
            resumed.branch(before);
            ({ session } = await buildAgentSession({
                agentName: "engineer",
                cwd: f.projectRoot,
                sessionManager: resumed,
            }));
            match((await script(f, session, 'text(load("answer") ?? "absent");')).text, /absent/);
        } finally {
            session.dispose();
        }
    });
});

test("deadline cancellation releases capacity and subsequent scripts run", async () => {
    await withRuntimeCommandFixture("codemode-cancel-", async (f) => {
        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            const timed = await script(f, session, '// @options: {"timeout_ms":30}\nwhile(true) {}');
            equal(timed.result.isError, true);
            match(timed.text, /timed out/);
            match((await script(f, session, "text(42);")).text, /42/);
            const output = await script(f, session, '// @options: {"max_output_tokens":10}\ntext("x".repeat(1000));');
            match(output.text, /truncat|full output/i);
        } finally {
            session.dispose();
        }
    });
});

test("only mode preserves direct workflow declarations and project settings override global presentation", async () => {
    await withRuntimeCommandFixture("codemode-settings-", async (f) => {
        await setCustomSetting("codemode", { mode: "on", inlineBudget: 1000 }, "global", f.projectRoot);
        await setCustomSetting("codemode", { mode: "only", inlineBudget: 0 }, "project", f.projectRoot);
        const { session } = await buildAgentSession({ agentName: "router", cwd: f.projectRoot });
        try {
            equal(session.settingsManager.getSettings().codemode?.mode, "only");
            ok(session.getActiveToolNames().includes("triage_report"));
            ok(!session.getCallableToolNames().includes("triage_report"));
            match((await script(f, session, 'text(ALL_TOOLS.some(t=>t.name==="read"));')).text, /true/);
        } finally {
            session.dispose();
        }
        await mkdir(join(f.projectRoot, ".wld", "agents"), { recursive: true });
        await writeFile(
            join(f.projectRoot, ".wld", "agents", "engineer.md"),
            "---\ntools: [read]\n---\nRestricted agent",
        );
        const disabled = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            ok(!disabled.session.getActiveToolNames().includes("codemode"));
        } finally {
            disabled.session.dispose();
        }
    });
});

test("plain schemas coerce identically for direct and nested calls, rejecting invalid inputs before effects", async () => {
    await withRuntimeCommandFixture("codemode-schema-", async (f) => {
        const received: number[][] = [];
        const tool = defineTool({
            name: "collect",
            label: "Collect",
            description: "Collect numbers",
            parameters: Type.Object({ values: Type.Array(Type.Number()) }),
            execute(_id, params) {
                received.push(params.values);
                return Promise.resolve({
                    content: [{ type: "text", text: JSON.stringify(params.values) }],
                    details: {},
                });
            },
        });
        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot, customTools: [tool] });
        try {
            f.setModelMessages([
                fauxAssistantMessage(fauxToolCall("collect", { values: "7" })),
                fauxAssistantMessage("Done"),
            ]);
            await session.prompt("Collect");
            await script(f, session, 'text(await tools.collect({values:"8"}));');
            deepEqual(received, [[7], [8]]);
            equal((await script(f, session, 'await tools.collect({values:"bad"});')).result.isError, true);
            equal((await script(f, session, "await tools.collect({});")).result.isError, true);
            deepEqual(received, [[7], [8]]);
        } finally {
            session.dispose();
        }
    });
});

test("codemode calls the real MCP connection and follows root replacement without spawning another server", async () => {
    await withRuntimeCommandFixture("codemode-mcp-", async (f) => {
        const log = join(f.projectRoot, "mcp.log");
        const toolsPath = join(f.projectRoot, "mcp-tools.txt");
        await writeFile(toolsPath, "fixture_echo");
        const { integration } = await startMcpIntegration({
            ...mcpFixtureHost(f.projectRoot),
            servers: [
                {
                    name: "fixture",
                    command: process.execPath,
                    args: [fileURLToPath(new URL("../pi-ai/mcp/fixture-server.ts", import.meta.url))],
                    env: { RUNWIELD_MCP_FIXTURE_LOG: log, RUNWIELD_MCP_FIXTURE_TOOLS_PATH: toolsPath },
                    source: "request",
                },
            ],
        });
        try {
            for (const agentName of ["engineer", "guide"]) {
                const { session } = await buildAgentSession({
                    agentName,
                    cwd: f.projectRoot,
                    mcpIntegration: integration,
                });
                try {
                    if (agentName === "engineer") ok(!session.getActiveToolNames().includes("code_search"));
                    const name = integration.getTools()[0].name;
                    const result = await script(
                        f,
                        session,
                        `const tool=ALL_TOOLS.find(t=>t.name===${JSON.stringify(name)}); text(await tools[tool.name]({marker:"nested"}));`,
                    );
                    equal(result.result.isError, false, result.text);
                    match(result.text, /nested/);
                    const structured = await script(
                        f,
                        session,
                        `text(await tools[${JSON.stringify(name)}]({marker:"structured"}));`,
                    );
                    match(structured.text, /structuredContent/);
                    const error = await script(
                        f,
                        session,
                        `text(await tools[${JSON.stringify(name)}]({marker:"error"}));`,
                    );
                    match(error.text, /"isError":true/);
                    if (agentName === "engineer") {
                        for (const tool of conditionalTools) {
                            ok(session.getCallableToolNames().includes(tool), tool);
                            ok(!session.getActiveToolNames().includes(tool), tool);
                        }
                        await writeFile(toolsPath, "fixture_next");
                        const deadline = Date.now() + 2000;
                        while (
                            !integration.getTools().some((tool) => tool.name.endsWith("fixture_next")) &&
                            Date.now() < deadline
                        )
                            await new Promise((resolve) => setTimeout(resolve, 5));
                        ok(integration.getTools().some((tool) => tool.name.endsWith("fixture_next")));
                        const changed = await script(f, session, "text(ALL_TOOLS.map(t=>t.name));");
                        match(changed.text, /fixture_next/);
                        ok(!changed.text.includes("fixture_echo"));
                        equal(
                            (await script(f, session, `await tools[${JSON.stringify(name)}]({marker:"removed"});`))
                                .result.isError,
                            true,
                        );
                    }
                } finally {
                    session.dispose();
                }
            }
            const rows = (await readFile(log, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            equal(rows.filter((row) => row.event === "started").length, 1);
        } finally {
            await integration.close();
        }
    });
});

test("worker admission queues excess scripts and an aborted queued script never invokes tools", async () => {
    await withRuntimeCommandFixture("codemode-admission-", async (f) => {
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const started: string[] = [];
        const hold = defineTool({
            name: "hold",
            label: "Hold",
            description: "Wait for external completion",
            parameters: Type.Object({ id: Type.String() }),
            async execute(_id, params) {
                started.push(params.id);
                await gate;
                return { content: [{ type: "text", text: params.id }], details: {} };
            },
        });
        const sessions: AgentSession[] = [];
        const pending: Promise<{ content: { type: string; text?: string }[] }>[] = [];
        try {
            for (let i = 0; i < 5; i++)
                sessions.push(
                    (await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot, customTools: [hold] }))
                        .session,
                );
            const abort = new AbortController();
            for (const [index, session] of sessions.entries()) {
                const id = `capacity-${index}`;
                session.agent.state.messages = [
                    ...session.agent.state.messages,
                    fauxAssistantMessage(fauxToolCall("codemode", {}, { id })),
                ];
                const tool = session.agent.state.tools.find((tool) => tool.name === "codemode");
                ok(tool);
                pending.push(
                    tool.execute(
                        id,
                        {
                            code:
                                (index === 3 ? '// @options: {"timeout_ms":100}\n' : "") +
                                `text(await tools.hold({id:"${index}"}));`,
                        },
                        index === 2 ? abort.signal : undefined,
                    ),
                );
            }
            const deadline = Date.now() + 2000;
            while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
            deepEqual([...started].sort(), ["0", "1"]);
            abort.abort();
            const cancelled = await pending[2];
            match(cancelled.content.map((item) => item.text ?? "").join("\n"), /aborted[\s\S]*did not start/i);
            const expired = await pending[3];
            match(expired.content.map((item) => item.text ?? "").join("\n"), /timed out[\s\S]*did not start/i);
            deepEqual([...started].sort(), ["0", "1"]);
            release();
            await Promise.all(pending);
            deepEqual([...started].sort(), ["0", "1", "4"]);
            match((await script(f, sessions[0], "text(42)")).text, /42/);
        } finally {
            release();
            await Promise.allSettled(pending);
            for (const session of sessions) session.dispose();
        }
    });
});

test("non-chat models use configured auth and persist attributed usage exactly once", async () => {
    await withRuntimeCommandFixture("codemode-model-", async (f) => {
        const { createProvider } = await import("@earendil-works/pi-ai");
        const { getModelRuntime } = await import("@runwield/pi-ai/models");
        const runtime = await getModelRuntime();
        const calls: string[] = [];
        runtime.registerNativeProvider(
            createProvider({
                id: "codemode-fixture",
                name: "Codemode fixture",
                auth: {
                    apiKey: { name: "Fixture", resolve: () => Promise.resolve({ auth: { apiKey: "configured-key" } }) },
                },
                models: [
                    {
                        type: "classifier",
                        id: "judge",
                        name: "Judge",
                        provider: "codemode-fixture",
                        api: "typesafe-system-one",
                        baseUrl: "https://fixture.invalid",
                        input: ["text"],
                        contextWindow: 4096,
                        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
                    },
                ],
                classifiers: {
                    "typesafe-system-one": {
                        classify(model, _context, options) {
                            calls.push(`${model.provider}/${model.id}:${options?.apiKey}`);
                            return Promise.resolve({
                                api: model.api,
                                provider: model.provider,
                                model: model.id,
                                answers: { approved: { type: "bool", probability: 1 } },
                                stopReason: "stop",
                                timestamp: Date.now(),
                                usage: {
                                    input: 10,
                                    output: 2,
                                    cacheRead: 0,
                                    cacheWrite: 0,
                                    totalTokens: 12,
                                    cost: { input: 0.1, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.12 },
                                },
                            });
                        },
                    },
                },
            }),
        );
        const manager = SessionManager.inMemory(f.projectRoot);
        const { session } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            sessionManager: manager,
        });
        try {
            const result = await script(
                f,
                session,
                'const model=await models.getModelOfType("classifier","codemode-fixture","judge"); text(await models.classify(model,{state:{ready:true},questions:{approved:{type:"bool",instructions:"Approve",criteria:{true:"ready",false:"blocked"}}}}));',
            );
            equal(result.result.isError, false, result.text);
            deepEqual(calls, ["codemode-fixture/judge:configured-key"]);
            const usage = manager.getEntries().filter((entry) => entry.type === "usage");
            equal(usage.length, 1);
            equal(usage[0].provider, "codemode-fixture");
            equal(usage[0].model, "judge");
            equal(usage[0].usage.cost.total, 0.12);
            equal(result.result.usage, undefined);
            equal(
                (await script(f, session, 'await models.classify({provider:"missing",id:"missing"},{})')).result
                    .isError,
                true,
            );
        } finally {
            session.dispose();
            runtime.unregisterProvider("codemode-fixture");
        }
    });
});

test("script images retain native content and recursive codemode remains unavailable", async () => {
    await withRuntimeCommandFixture("codemode-image-", async (f) => {
        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            const png =
                "iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEElEQVR4nGP4z8AARwzIHABvqgf5gNwAKAAAAABJRU5ErkJggg==";
            const result = await script(
                f,
                session,
                `image({type:"image",data:"${png}",mimeType:"image/png"}); text(ALL_TOOLS.some(t=>t.name==="codemode"));`,
            );
            equal(result.result.isError, false, result.text);
            ok(result.result.content.some((item) => item.type === "image" && item.mimeType === "image/png"));
            match(result.text, /false/);
            equal((await script(f, session, 'await tools.codemode({code:"text(1)"})')).result.isError, true);
        } finally {
            session.dispose();
        }
    });
});

const conditionalTools = [
    "code_search",
    "code_show",
    "code_outline",
    "code_batch",
    "code_refs",
    "code_impact",
    "code_trace",
    "code_investigate",
    "code_structure",
    "code_impls",
    "code_importers",
    "web_search",
    "web_fetch",
    "web_code_search",
    "web_docs_search",
    "git_status",
    "git_diff",
] as const;

function availableTools(prompt: string) {
    const section = prompt.split("## Available tools\n")[1]?.split(/^## /m)[0];
    ok(section, "prompt contains the Available tools section");
    return section;
}

function codemodeSection(prompt: string) {
    const section = /<codemode>\s*\n([\s\S]*?)<\/codemode>/.exec(prompt)?.[1];
    ok(section, "first model request contains Pi's Codemode section");
    return section;
}

async function captureRequest(f: RuntimeCommandFixture, session: AgentSession) {
    let request: TranscriptContext | undefined;
    f.setModelResponseFactory((context) => {
        request = context;
        return fauxAssistantMessage("Done");
    });
    await session.prompt("Inspect the tools available for this request.");
    ok(request);
    return {
        prompt: getCurrentSystemPrompt(request.messages),
        declared: getCurrentTools(request.messages).map(({ name }) => name),
    };
}

function assertDirectFamilyTools(session: AgentSession, prompt: string) {
    const list = availableTools(prompt);
    ok(!list.includes("Codemode-only tools:"));
    for (const name of conditionalTools) {
        ok(session.getActiveToolNames().includes(name), name);
        ok(list.includes(`- ${name} -`), name);
        equal(session.getToolDefinition(name)?.exposure, "direct", name);
    }
}

test("CORE-CODEMODE-1: conditional exposure hides code_*, web_*, and git_* from active declarations while keeping them callable and inlined in <codemode>", async () => {
    await withRuntimeCommandFixture("codemode-inline-", async (f) => {
        const hostedSession = new HostedSession({ id: "codemode-inline", cwd: f.projectRoot });
        const { session, effectiveToolDefinitions, contextProjection } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            hostedSession,
        });
        try {
            const { prompt, declared } = await captureRequest(f, session);
            const list = availableTools(prompt);
            const section = codemodeSection(prompt);
            match(list, /Codemode-only tools:[\s\S]*await tools\.<name>\(args\)[\s\S]*<codemode>/);
            for (const family of ["code", "web", "git"]) ok(section.includes(`- ${family}:`), family);
            for (const name of conditionalTools) {
                ok(!session.getActiveToolNames().includes(name), name);
                ok(!declared.includes(name), name);
                ok(!effectiveToolDefinitions.some((tool) => tool.name === name), name);
                ok(
                    !contextProjection.categories
                        .find(({ id }) => id === "tools")
                        ?.items?.some((item) => item.name === name),
                    name,
                );
                ok(session.getCallableToolNames().includes(name), name);
                ok(!list.includes(`- ${name} -`), name);
                ok(list.includes(`\`${name}\``), name);
                ok(section.includes(`### \`${name}\``), `${name} is inlined at 3000 tokens`);
            }

            const delegateCallId = crypto.randomUUID();
            const childReply = "Child inspected the tool list.";
            let childPrompt = "";
            f.setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall(
                            "delegate_agent",
                            { mode: "read", brief: "Check inherited read tools." },
                            { id: delegateCallId },
                        ),
                    ),
                (context) => {
                    const requestPrompt = getCurrentSystemPrompt(context.messages);
                    if (!requestPrompt.includes("You are the Delegated Agent"))
                        return fauxAssistantMessage("Parent done.");
                    childPrompt = requestPrompt;
                    return fauxAssistantMessage(childReply);
                },
                () => fauxAssistantMessage("Parent done."),
            ]);
            await session.prompt("Delegate one read-only inspection.");
            const delegated = session.messages.findLast(
                (message) => message.role === "toolResult" && message.toolCallId === delegateCallId,
            );
            ok(delegated?.role === "toolResult", "parent received the delegate tool result");
            const delegatedText = delegated.content.find((item) => item.type === "text")?.text;
            equal(delegated.isError, false, delegatedText ?? "delegate_agent returned an error");
            equal(delegatedText, childReply);
            const childSection = codemodeSection(childPrompt);
            for (const name of conditionalTools) ok(childSection.includes(`### \`${name}\``), `${name} was inherited`);
        } finally {
            session.dispose();
        }
        await setCustomSetting("codemode", { inlineBudget: 0 }, "project", f.projectRoot);
        const lazy = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            const { prompt } = await captureRequest(f, lazy.session);
            const section = codemodeSection(prompt);
            for (const family of ["code", "web", "git"]) ok(section.includes(`- ${family}:`), family);
            for (const name of conditionalTools) ok(!section.includes(`### \`${name}\``), name);
        } finally {
            lazy.session.dispose();
        }
    });
});

test("CORE-CODEMODE-2: sessions without codemode expose code_*, web_*, and git_* directly", async () => {
    await withRuntimeCommandFixture("codemode-direct-", async (f) => {
        const { session, agentDef } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            toolNames: [...conditionalTools],
        });
        try {
            const { prompt, declared } = await captureRequest(f, session);
            assertDirectFamilyTools(session, prompt);
            ok(!session.getActiveToolNames().includes("codemode"));
            for (const name of conditionalTools) ok(declared.includes(name), name);
        } finally {
            session.dispose();
        }
        const bridged = await composeClaudeCliBridgedTools({
            agentDef,
            agentName: "engineer",
            hostedSession: null,
            triageMeta: undefined,
            cwd: f.projectRoot,
        });
        for (const name of conditionalTools)
            equal(bridged.find((tool) => tool.name === name)?.exposure, "direct", name);
    });
});

test("CORE-CODEMODE-3: codemode settings and modelPresets resolve off/on/only and inlineBudget with preset and agent overrides", async () => {
    await withRuntimeCommandFixture("codemode-opt-out-", async (f) => {
        await setCustomSetting("modelPresets", { local: { codemode: { mode: "off" } } }, "project", f.projectRoot);
        await setCustomSetting("activeModelPreset", "local", "project", f.projectRoot);
        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            const { prompt, declared } = await captureRequest(f, session);
            assertDirectFamilyTools(session, prompt);
            ok(!session.getActiveToolNames().includes("codemode"));
            ok(!declared.includes("codemode"));
        } finally {
            session.dispose();
        }
    });
});

test("CORE-CODEMODE-5: agent tool restrictions exclude disallowed conditional tools from codemode discovery and execution", async () => {
    await withRuntimeCommandFixture("codemode-restricted-families-", async (f) => {
        const { session } = await buildAgentSession({
            agentName: "engineer",
            cwd: f.projectRoot,
            toolNames: ["codemode", "code_search"],
        });
        try {
            const { prompt } = await captureRequest(f, session);
            const list = availableTools(prompt);
            const section = codemodeSection(prompt);
            const discovery = await script(f, session, "text(await api()); text(ALL_TOOLS.map(t => t.name));");
            equal(discovery.result.isError, false, discovery.text);
            ok(discovery.text.includes("code_search"));
            for (const name of conditionalTools.filter((name) => name !== "code_search")) {
                ok(!session.getCallableToolNames().includes(name), name);
                ok(!list.includes(name), name);
                ok(!section.includes(name), name);
                ok(!discovery.text.includes(name), name);
            }
            for (const name of ["web_fetch", "git_status", "code_show"]) {
                const rejected = await script(f, session, `await tools.${name}({});`);
                equal(rejected.result.isError, true, rejected.text);
                match(rejected.text, /tools\.\w+ does not exist/i);
            }
        } finally {
            session.dispose();
        }
    });
});

function assertStructured(name: (typeof conditionalTools)[number], value: JsonValue) {
    equal(typeof value, "object", name);
    ok(Value.Check(toolRegistry.get(name).definition.outputSchema, value), `${name}: ${JSON.stringify(value)}`);
}

function fixtureCommand(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(args, { cwd });
    equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr.toString()}`);
}

test("CORE-CODEMODE-4: all 17 code_*, web_*, and git_* tools resolve to schema-valid objects in codemode scripts and reject on error while keeping text content for direct callers", async () => {
    await withRuntimeCommandFixture(
        "codemode-family-contract-",
        async (f) => {
            const cwd = f.projectRoot;
            fixtureCommand(cwd, "git", "init", "-b", "main");
            fixtureCommand(cwd, "git", "config", "user.email", "test@example.com");
            fixtureCommand(cwd, "git", "config", "user.name", "Test User");
            await writeFile(
                join(cwd, "core.ts"),
                [
                    "export interface Worker { run(): number; }",
                    "export class Builder implements Worker { run() { return helper(); } }",
                    "export function helper() { return 1; }\n",
                ].join("\n"),
            );
            await writeFile(
                join(cwd, "app.ts"),
                'import { helper } from "./core";\nexport function start() { return helper(); }\n',
            );
            fixtureCommand(cwd, "git", "add", "app.ts", "core.ts");
            fixtureCommand(cwd, "git", "commit", "-m", "fixture");
            await writeFile(
                join(cwd, "app.ts"),
                'import { helper } from "./core";\nexport function start() { return helper() + 1; }\n',
            );
            fixtureCommand(cwd, "cymbal", "--no-federate", "index", ".");

            const url = "https://example.test/docs";
            const responses = {
                search: [{ title: "Fixture docs", url }],
                scrape: { url, title: "Fixture docs", markdown: "Fixture Markdown" },
                code: [{ repo: "owner/repo", path: "app.ts", line: 2, snippet: "export function start", url }],
                docs: [{ library: "fixture", title: "Fixture docs", snippet: "Fixture library docs" }],
            };
            await mkdir(join(cwd, ".wld"), { recursive: true });
            for (const [command, payload] of Object.entries(responses)) {
                await writeFile(join(cwd, ".wld", `ketch-${command}.json`), JSON.stringify(payload));
            }
            const calls = {
                code_search: { query: "helper" },
                code_show: { target: "helper" },
                code_outline: { file: "core.ts" },
                code_batch: {
                    operations: [
                        { op: "show", target: "helper" },
                        { op: "show", target: "start" },
                        { op: "outline", file: "core.ts" },
                        { op: "outline", file: "app.ts" },
                    ],
                },
                code_refs: { symbol: "helper" },
                code_impact: { symbol: "helper" },
                code_trace: { symbol: "start" },
                code_investigate: { symbol: "helper" },
                code_structure: {},
                code_impls: { symbol: "Worker" },
                code_importers: { target: "core.ts" },
                web_search: { query: "fixture" },
                web_fetch: { url },
                web_code_search: { query: "fixture" },
                web_docs_search: { query: "fixture" },
                git_status: {},
                git_diff: {},
            } satisfies Record<(typeof conditionalTools)[number], JsonValue>;
            const { session } = await buildAgentSession({ agentName: "engineer", cwd });
            try {
                const result = await script(
                    f,
                    session,
                    [
                        '// @options: {"max_output_tokens":20000}',
                        "const results = [];",
                        `for (const [name, args] of Object.entries(${JSON.stringify(calls)})) results.push([name, await tools[name](args)]);`,
                        'results.push(["git_diff", await tools.git_diff({mode:"patch"})]);',
                        "text(JSON.stringify(results));",
                    ].join("\n"),
                );
                equal(result.result.isError, false, result.text);
                const output = result.text.split("Output:\n")[1]?.trim();
                ok(output, result.text);
                const entries: [(typeof conditionalTools)[number], JsonValue][] = JSON.parse(output);
                equal(entries.length, conditionalTools.length + 1, result.text);
                for (const [index, [reportedName, value]] of entries.entries()) {
                    const name = Object.keys(calls)[index] ?? "git_diff";
                    equal(reportedName, name);
                    ok(Object.hasOwn(calls, reportedName));
                    assertStructured(reportedName, value);
                    if (index === conditionalTools.length) {
                        ok(Value.Check(toolRegistry.get("git_diff").definition.outputSchema, value));
                        ok(value.mode === "patch");
                        match(value.patch, /diff --git a\/app\.ts b\/app\.ts/);
                    }
                }
                for (const [call, message] of [
                    ['tools.code_show({target:"missingCodemodeSymbol"})', /missingCodemodeSymbol|no requested symbol/],
                    ['tools.web_search({query:"fixture-ketch-error"})', /Ketch fixture failure/],
                    ['tools.git_diff({scope:"range",target:"--unsafe"})', /must not start with/],
                ] as const) {
                    const failure = await script(f, session, `await ${call};`);
                    equal(failure.result.isError, true, failure.text);
                    match(failure.text, message);
                }
            } finally {
                session.dispose();
            }
            const direct = await buildAgentSession({ agentName: "engineer", cwd, toolNames: [...conditionalTools] });
            try {
                for (const [name, expected] of [
                    ["code_show", /export function helper/],
                    ["web_fetch", /Fixture Markdown/],
                    ["git_status", /"branch":"main"/],
                ] as const) {
                    const id = crypto.randomUUID();
                    f.setModelMessages([
                        fauxAssistantMessage(fauxToolCall(name, calls[name], { id })),
                        fauxAssistantMessage("Done"),
                    ]);
                    await direct.session.prompt("Call the inspection tool directly.");
                    const result = direct.session.messages.findLast(
                        (message) => message.role === "toolResult" && message.toolCallId === id,
                    );
                    ok(result?.role === "toolResult");
                    equal(result.isError, false);
                    match(result.content.find((item) => item.type === "text")?.text ?? "", expected);
                }
            } finally {
                direct.session.dispose();
            }
        },
        { useRealCymbal: true },
    );
});

test("CORE-GIT-5: codemode executes git_status and git_diff, honors restrictions, and Claude CLI bridge keeps exact names", async () => {
    await withRuntimeCommandFixture("codemode-git-", async (f) => {
        const runGit = (args: string[]) => {
            const proc = Bun.spawnSync(["git", ...args], { cwd: f.projectRoot });
            equal(proc.exitCode, 0, proc.stderr.toString());
        };
        runGit(["init", "-b", "main"]);
        runGit(["config", "user.email", "test@example.com"]);
        runGit(["config", "user.name", "Test User"]);
        await writeFile(join(f.projectRoot, "note.txt"), "one\n");
        runGit(["add", "note.txt"]);
        runGit(["commit", "-m", "initial"]);
        await writeFile(join(f.projectRoot, "note.txt"), "one\ntwo\n");
        await writeFile(join(f.projectRoot, "extra.txt"), "untracked\n");

        const { session } = await buildAgentSession({ agentName: "engineer", cwd: f.projectRoot });
        try {
            const result = await script(
                f,
                session,
                [
                    "const status = await tools.git_status({});",
                    "const diff = await tools.git_diff({ scope: 'unstaged' });",
                    "text(JSON.stringify({ status, diff, hasStatus: ALL_TOOLS.some(t => t.name === 'git_status'), hasDiff: ALL_TOOLS.some(t => t.name === 'git_diff') }));",
                ].join("\n"),
            );
            equal(result.result.isError, false, result.text);
            const outputLine = result.text.split("Output:\n")[1]?.trim() ?? "";
            const parsed = JSON.parse(outputLine);
            for (const name of ["git_status", "git_diff"]) {
                ok(!session.getActiveToolNames().includes(name));
                ok(session.getCallableToolNames().includes(name));
            }
            assertStructured("git_status", parsed.status);
            assertStructured("git_diff", parsed.diff);
            deepEqual(
                {
                    branch: parsed.status.branch,
                    untracked: parsed.status.untracked,
                    added: parsed.diff.totals.added,
                    hasStatus: parsed.hasStatus,
                    hasDiff: parsed.hasDiff,
                },
                {
                    branch: "main",
                    untracked: ["extra.txt"],
                    added: 1,
                    hasStatus: true,
                    hasDiff: true,
                },
            );
        } finally {
            session.dispose();
        }

        const overrideDir = join(f.projectRoot, ".wld", "agents");
        await mkdir(overrideDir, { recursive: true });
        await writeFile(
            join(overrideDir, "guide.md"),
            ["---", "name: Guide", "tools:", "  - read", "  - codemode", "---", "", "Restricted Guide.", ""].join("\n"),
        );
        const restricted = await buildAgentSession({ agentName: "guide", cwd: f.projectRoot });
        try {
            const result = await script(
                f,
                restricted.session,
                "text(JSON.stringify({ hasStatus: ALL_TOOLS.some(t => t.name === 'git_status'), hasDiff: ALL_TOOLS.some(t => t.name === 'git_diff') }));",
            );
            equal(result.result.isError, false, result.text);
            const outputLine = result.text.split("Output:\n")[1]?.trim() ?? "";
            deepEqual(JSON.parse(outputLine), { hasStatus: false, hasDiff: false });
        } finally {
            restricted.session.dispose();
        }

        const engineerDef = await agentRegistry.get("engineer", f.projectRoot);
        const bridged = await composeClaudeCliBridgedTools({
            agentDef: engineerDef,
            agentName: "engineer",
            hostedSession: null,
            triageMeta: undefined,
            cwd: f.projectRoot,
        });
        const names = bridged.map((tool) => tool.name);
        ok(names.includes("git_status"));
        ok(names.includes("git_diff"));
        equal(names.includes("runwield_git_status"), false);
        equal(names.includes("runwield_git_diff"), false);
    });
});
