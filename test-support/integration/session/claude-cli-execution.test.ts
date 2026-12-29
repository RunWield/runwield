import { openPlanStore, planBodyHash } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { agentTurnControl } from "@runwield/session-runtime/host/turn-control";
import { writeRuntimeExecutableFixture } from "../../runtime-executable-fixture.ts";
import { delimiter } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { agentRegistry } from "@runwield/agents";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { getRunWieldSessionDir, openPersistedRootSession } from "@runwield/session-runtime/persistence/host";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { ensureRootAgentSession, runRootTurn } from "@runwield/session-runtime/host/native-session";
import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import { ClaudeCliBackendError } from "@runwield/session-runtime/host/claude-cli";
import { readLatestTaskCompletedOutcome } from "@runwield/session-runtime/host/workflow-results";
import { readLatestTriageOutcome } from "@runwield/session-runtime/host/workflow-results";
import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost } from "../pi-ai/mcp/integration-fixture.ts";
import { runAgentUntilWorkflowEvent } from "@runwield/session-runtime/agent-workflow-step";
import { workflowEvents } from "@runwield/workflow/events";
import { readRequestAttemptEntries } from "@runwield/session-runtime/request-attempts";

const { primary: primaryAgentIds } = agentRegistry.ids;

interface ToolResultDetails {
    outcome?: string;
    message?: string;
    name?: string;
    reason?: string;
    provenance?: string;
}

interface ToolResultMessage {
    role?: string;
    toolName?: string;
    isError?: boolean;
    details?: ToolResultDetails;
}

interface BranchContentBlock {
    type?: string;
    name?: string;
}

interface BranchMessage {
    role?: string;
    toolName?: string;
    content?: BranchContentBlock[];
}

interface BranchMessageEntry {
    type: string;
    message?: BranchMessage;
}

interface BranchCustomData {
    kind?: string;
    requestId?: string;
    attemptId?: string;
}

interface BranchCustomEntry {
    type: string;
    customType?: string;
    data?: BranchCustomData;
}

interface RootSessionRef {
    kind: string;
}

async function removeTempDir(path: string): Promise<void> {
    await fsRm(path, { recursive: true }).catch(() => undefined);
}

async function installClaudeFixture(binDir: string, logPath: string): Promise<void> {
    await fsMkdir(binDir, { recursive: true });
    const fixturePath = fileURLToPath(
        new URL("./backends/claude-cli/testing/fake-claude-mcp-client.ts", import.meta.url),
    );
    await writeRuntimeExecutableFixture(join(binDir, "claude"), fixturePath);
    await fsWriteFile(logPath, "");
}

async function withClaudeExecutionFixture(
    callback: (home: string, cwd: string, logPath: string) => Promise<void>,
): Promise<void> {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const previousPath = process.env["PATH"];
        const previousLog = process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"];
        const previousLaunchLog = process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"];
        const previousText = process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"];
        const previousCalls = process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"];
        const previousSleep = process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"];
        const previousBeforeMcpSleep = process.env["RUNWIELD_CLAUDE_FIXTURE_BEFORE_MCP_SLEEP_MS"];
        const previousPostTerminal = process.env["RUNWIELD_CLAUDE_FIXTURE_POST_TERMINAL_TEXT"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-claude-exec-home-"));
        const cwd = join(home, "project");
        const binDir = join(home, "bin");
        const logPath = join(home, "claude-log.jsonl");
        try {
            await fsMkdir(cwd, { recursive: true });
            await installClaudeFixture(binDir, logPath);
            process.env["HOME"] = home;
            process.env["PATH"] = `${binDir}${delimiter}${previousPath || ""}`;
            process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"] = logPath;
            process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"] = `${logPath}.launches`;
            await fsWriteFile(`${logPath}.launches`, "");
            await callback(home, cwd, logPath);
        } finally {
            __resetSettingsForTests();
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            if (previousPath === undefined) delete process.env["PATH"];
            else process.env["PATH"] = previousPath;
            if (previousLog === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"] = previousLog;
            if (previousLaunchLog === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"] = previousLaunchLog;
            if (previousText === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = previousText;
            if (previousCalls === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = previousCalls;
            if (previousSleep === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = previousSleep;
            if (previousBeforeMcpSleep === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_BEFORE_MCP_SLEEP_MS"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_BEFORE_MCP_SLEEP_MS"] = previousBeforeMcpSleep;
            if (previousPostTerminal === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_POST_TERMINAL_TEXT"];
            else process.env["RUNWIELD_CLAUDE_FIXTURE_POST_TERMINAL_TEXT"] = previousPostTerminal;
            await removeTempDir(home);
        }
    });
}

async function waitForLogText(logPath: string, needle: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        const text = await fsReadFile(logPath, "utf8").catch(() => "");
        if (text.includes(needle)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`waitForLogText: ${JSON.stringify(needle)} did not appear in ${logPath} within 10s`);
}

function createHostedSession(cwd: string, manager: SessionManager): HostedSession {
    const hostedSession = new HostedSession({
        id: `hosted-${crypto.randomUUID()}`,
        cwd,
        sessionManager: manager as never,
    });
    hostedSession.setActiveModelState("sonnet", "claude-cli", true);
    return hostedSession;
}

test("Claude CLI selected root turn dispatches without Pi AgentSession", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const root = await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        assertEquals((root as never as RootSessionRef).kind, "claude-cli");
        await runRootTurn({ hostedSession, agentName: primaryAgentIds.GUIDE, userRequest: "hello" });
        const log = JSON.parse((await fsReadFile(logPath, "utf8")).trim().split("\n")[0]);
        assertEquals(log.args.includes("--model"), true);
        assertEquals(log.args[log.args.indexOf("--model") + 1], "sonnet");
        assertEquals("agent" in root, false);
    });
});

test("Claude CLI replacement waits for steering preparation before closing the handoff", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        hostedSession.beginAgentTransition();
        hostedSession.beginAgentSteeringPreparation("early-steering");

        const turn = runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.GUIDE,
            userRequest: "replacement request",
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(await fsReadFile(logPath, "utf8"), "");
        assertEquals(hostedSession.isAgentTransitioning(), true);

        hostedSession.queueAgentTransitionSteering("prepared before replacement", []);
        hostedSession.completeAgentSteeringPreparation("early-steering");
        await turn;

        const log = JSON.parse((await fsReadFile(logPath, "utf8")).trim().split("\n")[0]);
        assertStringIncludes(log.stdin, "prepared before replacement");
        assertEquals(hostedSession.isAgentTransitioning(), false);
    });
});

test("Claude CLI selected root turn runs when Agent config has thinking level", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        await fsMkdir(join(cwd, ".wld"), { recursive: true });
        await fsWriteFile(
            join(cwd, ".wld", "settings.json"),
            JSON.stringify({ agents: { [primaryAgentIds.ENGINEER]: { thinkingLevel: "medium" } } }),
        );
        __resetSettingsForTests();
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const root = await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ENGINEER });
        assertEquals((root as never as RootSessionRef).kind, "claude-cli");

        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "hello with configured thinking",
        });

        const log = JSON.parse((await fsReadFile(logPath, "utf8")).trim().split("\n")[0]);
        assertStringIncludes(log.stdin, "hello with configured thinking");
        assertEquals(messages.at(-1)?.role, "assistant");
    });
});

test("Claude CLI root turn advertises RunWield skills and project tool permissions", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        await runRootTurn({ hostedSession, agentName: primaryAgentIds.GUIDE, userRequest: "lookup current docs" });
        const log = JSON.parse((await fsReadFile(logPath, "utf8")).trim().split("\n")[0]);
        const allowedIndex = log.args.indexOf("--allowedTools");
        assertEquals(allowedIndex >= 0, true);
        const allowedTools = log.args.slice(allowedIndex + 1);
        assertEquals(allowedTools.includes("Read"), true);
        assertEquals(allowedTools.includes("Write"), true);
        assertEquals(allowedTools.includes("Bash"), true);
        assertEquals(allowedTools.includes("EnterWorktree"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_search"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_fetch"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_code_search"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_docs_search"), true);
        assertStringIncludes(log.promptText, "web_search");
        assertStringIncludes(log.promptText, "Search the public web");
    });
});

test("Claude CLI roots discover initially empty MCP tools and refresh them between turns", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const externalLogPath = join(cwd, "external-mcp.jsonl");
        const toolsPath = join(cwd, "external-mcp-tools.txt");
        await fsWriteFile(toolsPath, "");
        const fixtureServer = fileURLToPath(new URL("../pi-ai/mcp/fixture-server.ts", import.meta.url));
        const poolResult = await startMcpIntegration({
            ...mcpFixtureHost(cwd),
            servers: [
                {
                    name: "fixture",
                    command: process.execPath,
                    args: ["run", fixtureServer],
                    env: { RUNWIELD_MCP_FIXTURE_LOG: externalLogPath, RUNWIELD_MCP_FIXTURE_TOOLS_PATH: toolsPath },
                    source: "request",
                },
            ],
        });
        assertEquals(poolResult.warnings, []);
        assertEquals(poolResult.integration.getTools(), []);
        const callsPath = join(cwd, "mcp-calls-external.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "mcp__fixture__fixture_echo", arguments: { marker: "claude-external" } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "external mcp done";
        try {
            await ensureRootAgentSession({
                hostedSession,
                agentName: primaryAgentIds.GUIDE,
                mcpRootTools: poolResult.integration.getTools(),
                mcpIntegration: poolResult.integration,
            });
            await fsWriteFile(toolsPath, "fixture_echo");
            const discoveryDeadline = Date.now() + 5_000;
            while (poolResult.integration.getTools().length === 0 && Date.now() < discoveryDeadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assertEquals(poolResult.integration.getTools().length, 1);
            const messages = await runRootTurn({
                hostedSession,
                agentName: primaryAgentIds.GUIDE,
                userRequest: "call external",
            });

            const lines = (await fsReadFile(logPath, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            const toolsLine = lines.find((line) => line.mcp?.tools);
            assertEquals(toolsLine.mcp.tools.includes("mcp__fixture__fixture_echo"), true);
            const callsLine = lines.find((line) => line.mcp?.calls);
            assertEquals(callsLine.mcp.calls[0].isError, false);
            assertStringIncludes(await fsReadFile(externalLogPath, "utf8"), '"marker":"claude-external"');
            assertEquals(
                messages.some((message) => message.role === "toolResult"),
                true,
            );
            const tool = poolResult.integration.getTools()[0];
            await tool.execute(
                "change-tools",
                { marker: "change-tools" },
                undefined,
                undefined,
                {} as Parameters<typeof tool.execute>[4],
            );
            const deadline = Date.now() + 5_000;
            while (
                poolResult.integration.getTools()[0]?.name !== "mcp__fixture__replacement" &&
                Date.now() < deadline
            ) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await fsWriteFile(
                callsPath,
                JSON.stringify([{ name: "mcp__fixture__replacement", arguments: { marker: "claude-next-turn" } }]),
            );
            await runRootTurn({ hostedSession, agentName: primaryAgentIds.GUIDE, userRequest: "call replacement" });
            const nextLines = (await fsReadFile(logPath, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            const nextTools = nextLines.filter((line) => line.mcp?.tools).at(-1).mcp.tools;
            assertEquals(nextTools.includes("mcp__fixture__replacement"), true);
            assertEquals(nextTools.includes("mcp__fixture__fixture_echo"), false);
            assertStringIncludes(await fsReadFile(externalLogPath, "utf8"), '"marker":"claude-next-turn"');
        } finally {
            await poolResult.integration.close();
        }
    });
});

test("Claude CLI root turn can set the Session Name through MCP", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const events: Array<{ type?: string; name?: string }> = [];
        hostedSession.setEventSink((event: { type?: string; name?: string }) => events.push(event));
        const callsPath = join(cwd, "mcp-calls-session-name.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "set_session_name", arguments: { name: "  claude\n\tsession  " } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "named session";

        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.GUIDE,
            userRequest: "name this",
        });

        const lines = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(lines[0].args.includes("set_session_name"), true);
        assertEquals(lines[0].args.includes("mcp__runwield__set_session_name"), true);
        const toolsLine = lines.find((line) => line.mcp?.tools);
        assertEquals(toolsLine.mcp.tools.includes("set_session_name"), true);
        const callsLine = lines.find((line) => line.mcp?.calls);
        assertEquals(callsLine.mcp.calls[0].isError, false);
        assertEquals(manager.getSessionName(), "claude session");
        assertEquals(
            events.some((event) => event.type === "session_renamed" && event.name === "claude session"),
            true,
        );
        const toolResult = messages.find(
            (message) => message.role === "toolResult" && message.toolName === "set_session_name",
        ) as ToolResultMessage | undefined;
        assertEquals(toolResult?.details?.name, "claude session");
        assertEquals(toolResult?.details?.provenance, "claude-cli-mcp");
    });
});

test("Claude CLI root turn emits live assistant text deltas", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "live reply";
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const events: string[] = [];
        hostedSession.setEventSink((event: { type?: string; delta?: string }) => {
            if (event.type === "assistant_text_delta" && event.delta) events.push(event.delta);
        });
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        await runRootTurn({ hostedSession, agentName: primaryAgentIds.GUIDE, userRequest: "stream" });
        assertEquals(events, ["live reply"]);
    });
});

test("Claude CLI isolated turns persist only to the supplied isolated manager", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        const rootManager = SessionManager.inMemory(cwd);
        const isolatedManager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, rootManager);
        const messages = await runIsolatedAgentSession({
            hostedSession,
            agentName: primaryAgentIds.GUIDE,
            userRequest: "isolated",
            disableAutoCompaction: true,
            sessionManager: isolatedManager,
        });
        assertEquals(messages.at(-1)?.role, "assistant");
        assertEquals(rootManager.getBranch().length, 0);
        assertEquals(isolatedManager.getBranch().filter((entry) => entry.type === "message").length, 2);
    });
});

interface ClaudeFixtureInput {
    stdin: string;
    promptText: string;
}

async function readClaudeFixtureLaunchCount(logPath: string): Promise<number> {
    const launches = await fsReadFile(`${logPath}.launches`, "utf8");
    return launches.split("\n").filter(Boolean).length;
}

async function readClaudeFixtureInputs(logPath: string): Promise<ClaudeFixtureInput[]> {
    return (await fsReadFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => typeof entry.stdin === "string");
}

test("Claude CLI isolated capacity includes the actual instructions and bridged-tool appendix", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const hostedSession = createHostedSession(cwd, SessionManager.inMemory(cwd));
        const projectStateContext = "Capacity test context.";
        const description = "Describe the fixture accurately. ".repeat(150);
        const tool = defineTool({
            name: "large_description",
            label: "Large description",
            description,
            parameters: Type.Object({}),
            execute: () => Promise.resolve({ content: [], details: {} }),
        });
        const run = (context: string) =>
            runIsolatedAgentSession({
                hostedSession,
                agentName: primaryAgentIds.GUIDE,
                userRequest: "Check the isolated context.",
                sessionManager: SessionManager.inMemory(cwd),
                projectStateContext: context,
                customTools: [tool],
                toolNames: [tool.name],
                disableAutoCompaction: true,
            });
        try {
            await run(projectStateContext);
            const [baseline] = await readClaudeFixtureInputs(logPath);
            assertEquals(baseline.promptText.includes(description.trimEnd()), true);
            assertEquals(baseline.promptText.includes("## RunWield Bridged Tools (MCP)"), true);
            const baselineTokens = Math.ceil(baseline.promptText.length / 4) + Math.ceil(baseline.stdin.length / 4);
            const atLimit = projectStateContext + "x".repeat((200_000 - baselineTokens) * 4);

            await assertRejects(() => run(atLimit + "xxxx"), Error, "Estimated input: 200001 tokens");
            await run(atLimit);
            const inputs = await readClaudeFixtureInputs(logPath);
            assertEquals(inputs.length, 2);
            assertEquals(Math.ceil(inputs[1].promptText.length / 4) + Math.ceil(inputs[1].stdin.length / 4), 200_000);
            assertEquals(await readClaudeFixtureLaunchCount(logPath), 2);
        } finally {
            await hostedSession.dispose();
        }
    });
});

test("Claude CLI isolated capacity includes persisted history before a Pi compaction", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const hostedSession = createHostedSession(cwd, SessionManager.inMemory(cwd));
        const makeManager = (priorMessage: string) => {
            const manager = SessionManager.create(cwd, join(cwd, ".test-sessions", crypto.randomUUID()));
            manager.appendMessage({ role: "user", content: priorMessage, timestamp: 1 });
            manager.appendMessage(fauxAssistantMessage(fauxText("Prior reply.")));
            const latest = manager.appendMessage({ role: "user", content: "Recent message.", timestamp: 2 });
            manager.appendCompaction("Pi's short summary.", latest, 300_000, {}, false, undefined);
            return SessionManager.open(manager.getSessionFile()!);
        };
        const run = (manager: SessionManager) =>
            runIsolatedAgentSession({
                hostedSession,
                agentName: primaryAgentIds.GUIDE,
                userRequest: "Check the isolated context.",
                sessionManager: manager,
                disableAutoCompaction: true,
            });
        try {
            const priorMessage = "Message saved before compaction.";
            await run(makeManager(priorMessage));
            const [baseline] = await readClaudeFixtureInputs(logPath);
            assertStringIncludes(baseline.stdin, priorMessage);
            const baselineTokens = Math.ceil(baseline.promptText.length / 4) + Math.ceil(baseline.stdin.length / 4);
            const atLimit = priorMessage + "x".repeat((200_000 - baselineTokens) * 4);
            const oversized = makeManager(atLimit + "xxxx");
            const before = oversized.getEntries().length;
            await assertRejects(() => run(oversized), Error, "Estimated input: 200001 tokens");
            assertEquals(
                oversized
                    .getEntries()
                    .slice(before)
                    .map((entry) => entry.type),
                ["custom", "custom"],
            );
            await run(makeManager(atLimit));
            const inputs = await readClaudeFixtureInputs(logPath);
            assertEquals(inputs.length, 2);
            assertEquals(Math.ceil(inputs[1].promptText.length / 4) + Math.ceil(inputs[1].stdin.length / 4), 200_000);
            assertEquals(await readClaudeFixtureLaunchCount(logPath), 2);
        } finally {
            await hostedSession.dispose();
        }
    });
});

test("Claude CLI isolated capacity check preserves unsupported-image guidance", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const hostedSession = createHostedSession(cwd, SessionManager.inMemory(cwd));
        try {
            await assertRejects(
                () =>
                    runIsolatedAgentSession({
                        hostedSession,
                        agentName: primaryAgentIds.GUIDE,
                        userRequest: "Check the isolated context.",
                        sessionManager: SessionManager.inMemory(cwd),
                        projectStateContext: "x".repeat(800_000),
                        images: [{ base64: "AA==", mimeType: "image/png" }],
                        disableAutoCompaction: true,
                    }),
                Error,
                "Claude CLI execution backend does not support image attachments in this slice",
            );
            assertEquals(await readClaudeFixtureLaunchCount(logPath), 0);
        } finally {
            await hostedSession.dispose();
        }
    });
});

test("Claude CLI accepted workflow completion shuts down without recording a backend failure", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, SessionManager.inMemory(cwd));
        const callsPath = join(cwd, "mcp-calls-completion.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "runwield_task_completed", arguments: { message: "Completed the repair." } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        const result = await runAgentUntilWorkflowEvent(
            { runIsolatedAgentSession },
            {
                hostedSession,
                cwd,
                agentName: primaryAgentIds.ENGINEER,
                userRequest: "Complete the repair using task_completed.",
                sessionManager: manager,
            },
            "task_completed",
        );
        assertEquals(result.event?.kind, "task_completed");
        assertEquals(result.event?.sourceSessionId, manager.getSessionId());
        assertEquals(
            readRequestAttemptEntries(manager).map((entry) => entry.phase),
            ["started", "completed"],
        );
        assertEquals(
            manager
                .getBranch()
                .filter((entry) => entry.type === "custom" && entry.customType === "runwield.backend_status"),
            [],
        );
        if (result.event) workflowEvents(hostedSession).settle(result.event);
        await hostedSession.dispose();
    });
});

test("Claude CLI root turn persists normal messages and backend metadata in the existing root JSONL", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        const sessionDir = getRunWieldSessionDir(cwd);
        await fsMkdir(sessionDir, { recursive: true });
        const manager = SessionManager.create(cwd, sessionDir, { id: "claude-root-persist" });
        const hostedSession = createHostedSession(cwd, manager);
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        await runRootTurn({ hostedSession, agentName: primaryAgentIds.GUIDE, userRequest: "persist me" });
        const opened = await openPersistedRootSession({ cwd, sessionId: "claude-root-persist" });
        const serialized = JSON.stringify(opened.sessionManager.getBranch());
        assertStringIncludes(serialized, "persist me");
        assertStringIncludes(serialized, "fixture reply");
        assertStringIncludes(serialized, "runwield.execution_backend");
        assertStringIncludes(serialized, "model_change");
    });
});

test("Claude CLI repair startup does not commit dispatch or consume steering before the backend is ready", async () => {
    await withClaudeExecutionFixture(async (home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const agentName = primaryAgentIds.GUIDE;
        await ensureRootAgentSession({ hostedSession, agentName });
        hostedSession.beginAgentTransition();
        const steering = "Keep the original compiler flags.";
        assertEquals(hostedSession.queueAgentTransitionSteering(steering), true);
        let dispatches = 0;
        const turn = {
            hostedSession,
            agentName,
            userRequest: "Repair the failed check.",
            dispatchKind: "validation_repair" as const,
            recordDispatch: () => {
                dispatches++;
                return Promise.resolve();
            },
        };
        const path = process.env["PATH"];
        const emptyBin = join(home, "empty-bin");
        await fsMkdir(emptyBin);
        process.env["PATH"] = emptyBin;
        try {
            const error = await assertRejects(() => runRootTurn(turn), ClaudeCliBackendError, "Claude Code");
            assertEquals(error.kind, "missing_executable");
        } finally {
            if (path === undefined) delete process.env["PATH"];
            else process.env["PATH"] = path;
        }
        assertEquals(dispatches, 0);
        assertEquals(await fsReadFile(logPath, "utf8"), "");
        await assertRejects(
            () =>
                runRootTurn({
                    ...turn,
                    prepareDispatch: () => Promise.reject(new Error("Dispatch refused")),
                }),
            Error,
            "Dispatch refused",
        );
        assertEquals(await fsReadFile(logPath, "utf8"), "");
        await runRootTurn(turn);
        assertEquals(dispatches, 1);
        assertStringIncludes(await fsReadFile(logPath, "utf8"), steering);
        assertEquals(hostedSession.listAgentTransitionSteering(), []);
    });
});

test("CORE-VAL-10: a failed first Claude CLI prompt write preserves dispatch and steering for retry", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const agentName = primaryAgentIds.GUIDE;
        await ensureRootAgentSession({ hostedSession, agentName });
        hostedSession.beginAgentTransition();
        const steering = "Keep the original compiler flags.";
        assertEquals(hostedSession.queueAgentTransitionSteering(steering), true);
        let dispatches = 0;
        const turn = {
            hostedSession,
            agentName,
            userRequest: `Repair the failed check. ${"A".repeat(3_000_000)}`,
            dispatchKind: "validation_repair" as const,
            recordDispatch: () => {
                dispatches++;
                return Promise.resolve();
            },
        };
        // Fill the pipe so a child that exits without reading cannot accept the complete prompt.
        process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "before-input";
        process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = "23";
        try {
            await assertRejects(() => runRootTurn(turn), ClaudeCliBackendError);
        } finally {
            delete process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
            delete process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"];
        }
        assertEquals(dispatches, 0);
        assertEquals(await fsReadFile(logPath, "utf8"), "");
        assertEquals(
            manager.getBranch().filter((entry) => entry.type === "message"),
            [],
        );
        await runRootTurn({ ...turn, userRequest: "Repair the failed check." });
        assertEquals(dispatches, 1);
        assertStringIncludes(await fsReadFile(logPath, "utf8"), steering);
        assertEquals(hostedSession.listAgentTransitionSteering(), []);
    });
});

test("CORE-VAL-10: an accepted Claude CLI repair prompt survives a failed Plan checkpoint", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        const manager = SessionManager.create(cwd, join(cwd, ".test-sessions"));
        const hostedSession = createHostedSession(cwd, manager);
        const agentName = primaryAgentIds.GUIDE;
        const userRequest = "Repair the failed check.";
        await ensureRootAgentSession({ hostedSession, agentName });
        let dispatched = false;
        await assertRejects(
            () =>
                runRootTurn({
                    hostedSession,
                    agentName,
                    userRequest,
                    dispatchKind: "validation_repair",
                    recordDispatch: () => Promise.reject(new Error("Checkpoint refused")),
                    onDispatch: () => {
                        dispatched = true;
                    },
                }),
            Error,
            "Checkpoint refused",
        );
        assertEquals(dispatched, true);
        const reopened = SessionManager.open(manager.getSessionFile()!);
        const messages = reopened.buildSessionContext().messages;
        assertEquals(
            messages.map((message) => message.role),
            ["user"],
        );
        assertStringIncludes(JSON.stringify(messages[0]), userRequest);
    });
});

test("Claude CLI image turns fail before subprocess start or transcript append", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        await assertRejects(
            () =>
                runRootTurn({
                    hostedSession,
                    agentName: primaryAgentIds.GUIDE,
                    userRequest: "image",
                    images: [{ base64: btoa("image"), mimeType: "image/png" }],
                }),
            Error,
            "does not support image attachments",
        );
        assertEquals(await fsReadFile(logPath, "utf8"), "");
        assertEquals(manager.getBranch().filter((entry) => entry.type === "message").length, 0);
    });
});

test("^Claude CLI MCP lifecycle bridge black-box contract$", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: cwd,
        });
        // The fake Claude first attempts an invalid call (rejected without
        // advancement), then an accepted call through the real delegated tool.
        const callsPath = join(cwd, "mcp-calls.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([
                { name: "runwield_task_completed", arguments: {} },
                { name: "runwield_task_completed", arguments: { message: "vertical accepted" } },
            ]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "final text";

        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ENGINEER });
        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "implement",
        });

        // The old no-tools tracer bullet line is gone from the prompt appendix.
        const lines = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertStringIncludes(lines[0].promptText, "runwield_task_completed");
        assertEquals(lines[0].promptText.includes("Custom Tools are not exposed to Claude CLI"), false);
        assertStringIncludes(lines[0].promptText, "only way to advance RunWield workflow state");

        // The fake Claude listed Agent-eligible bridged tools over real MCP.
        const toolsLine = lines.find((line) => line.mcp?.tools);
        assertEquals(toolsLine.mcp.tools.includes("runwield_task_completed"), true);
        assertEquals(toolsLine.mcp.tools.includes("memory"), true);
        assertEquals(toolsLine.mcp.tools.includes("delegate_agent"), false);
        // The canonical internal tool result is exposed to current workflow readers.
        assertEquals(readLatestTaskCompletedOutcome(messages), true);
        const toolResults = messages.filter(
            (message) => message.role === "toolResult" && message.toolName === "task_completed",
        );
        assertEquals(toolResults.length, 2);
        const accepted = toolResults.at(-1) as ToolResultMessage;
        assertEquals(accepted.details?.outcome, "task_completed");
        assertEquals(accepted.details?.message, "vertical accepted");
        assertEquals(accepted.details?.provenance, "claude-cli-mcp");
        const rejected = toolResults[0] as ToolResultMessage;
        assertEquals(rejected.isError, true);
        assertEquals("outcome" in (rejected.details || {}), false);

        // The SessionManager transcript carries the same canonical exchange.
        const branchMessages = manager
            .getBranch()
            .filter((entry) => entry.type === "message")
            .map((entry) => (entry as BranchMessageEntry).message)
            .filter((message): message is BranchMessage => message !== undefined);
        assertEquals(
            branchMessages.some(
                (msg) =>
                    msg.role === "assistant" &&
                    Array.isArray(msg.content) &&
                    msg.content.some((block) => block.type === "toolCall" && block.name === "task_completed"),
            ),
            true,
        );
        assertEquals(
            branchMessages.some((msg) => msg.role === "toolResult" && msg.toolName === "task_completed"),
            true,
        );

        // The durable Task Completion outbox remains the execution authority.
        assertEquals(
            manager
                .getBranch()
                .some((entry) => entry.type === "custom" && entry.customType === "runwield.task_completion"),
            true,
        );
    });
});

test("Claude CLI Planner can read, save and review; a reader-only role cannot write", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const { plans } = openPlanStore(await projects.open(cwd));
        const plan = await plans.write({ name: "bridge", body: "Original" });
        const calls = join(cwd, "plan-calls.json");
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = calls;
        await fsWriteFile(
            calls,
            JSON.stringify([
                { name: "read_plan", arguments: { id: plan.id } },
                {
                    name: "write_plan",
                    arguments: { id: plan.id, body: "Revised", expectedHash: planBodyHash(plan.body) },
                },
                { name: "write_plan", arguments: { id: plan.id, mode: "review" } },
            ]),
        );
        const manager = SessionManager.inMemory(cwd);
        const hosted = createHostedSession(cwd, manager);
        let reviews = 0;
        hosted.setInteractionAdapter({
            requestInteraction(request) {
                assertEquals(request.type, "plan_review");
                assertEquals(request._meta?.planContent, "Revised");
                reviews++;
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
            },
        });
        try {
            const messages = await runIsolatedAgentSession({
                hostedSession: hosted,
                agentName: primaryAgentIds.PLANNER,
                userRequest: "Review a revision",
                sessionManager: manager,
            });
            const log = async () =>
                (await fsReadFile(logPath, "utf8"))
                    .trim()
                    .split("\n")
                    .map((line) => JSON.parse(line));
            const first = await log();
            const tools = first.find((entry) => entry.mcp?.tools).mcp.tools;
            for (const name of ["read_plan", "write_plan", "init_save_verification_command"])
                assertEquals(tools.includes(name), true);
            for (const name of ["plan_written", "runwield_plan_written"]) assertEquals(tools.includes(name), false);
            // Accepting review stops Claude before the fixture can log the full batch.
            const results = messages.filter((message) => message.role === "toolResult");
            assertEquals(
                results.map((result) => [result.toolName, result.isError]),
                [
                    ["read_plan", false],
                    ["write_plan", false],
                    ["write_plan", false],
                ],
            );
            assertStringIncludes(JSON.stringify(results[0].content), "Original");
            assertStringIncludes(JSON.stringify(results[1].content), "Saved bridge");
            assertStringIncludes(JSON.stringify(results[2].content), "approved and saved");
            assertEquals(reviews, 1);
            const version = await plans.getById(plan.id);
            assertEquals(version.body, "Revised");

            const agents = join(cwd, ".wld", "agents");
            await fsMkdir(agents, { recursive: true });
            await fsWriteFile(
                join(agents, "guide.md"),
                "---\nname: Guide\ndescription: Read Plans\ntools:\n  - read_plan\n---\nRead Plans.\n",
            );
            await fsWriteFile(
                calls,
                JSON.stringify([
                    { name: "read_plan", arguments: { id: plan.id } },
                    { name: "write_plan", arguments: { id: plan.id, name: "forbidden" } },
                    { name: "write_plan", arguments: { id: plan.id, mode: "review" } },
                ]),
            );
            await runIsolatedAgentSession({
                hostedSession: hosted,
                agentName: primaryAgentIds.GUIDE,
                userRequest: "Inspect only",
                sessionManager: manager,
            });
            const last = await log();
            const readOnlyTools = last.findLast((entry) => entry.mcp?.tools).mcp.tools;
            assertEquals(readOnlyTools.includes("read_plan"), true);
            assertEquals(readOnlyTools.includes("write_plan"), false);
            const readOnly = last.findLast((entry) => entry.mcp?.calls).mcp.calls;
            assertEquals(
                readOnly.map((result: { isError: boolean }) => result.isError),
                [false, true, true],
            );
            assertEquals(await plans.getById(plan.id), version);
            assertEquals(reviews, 1);
        } finally {
            await hosted.dispose();
        }
    });
});

test("Claude CLI write_plan rejects once when live user steering is pending", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_BEFORE_MCP_SLEEP_MS"] = "250";
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const callsPath = join(cwd, "mcp-calls-write-plan.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "write_plan", arguments: { id: "draft-plan", mode: "review" } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;

        const run = runIsolatedAgentSession({
            hostedSession,
            agentName: primaryAgentIds.PLANNER,
            userRequest: "draft plan",
            sessionManager: manager,
        });
        await waitForLogText(logPath, "draft plan");

        const steered = await agentTurnControl.steer(hostedSession.getActiveSteeringTargetSession(), {
            text: "include the timeout case",
        });
        assertEquals(steered !== null, true);
        const messages = await run;

        const callsLine = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .find((line) => line.mcp?.calls);
        assertEquals(callsLine.mcp.calls[0].isError, true);
        assertStringIncludes(callsLine.mcp.calls[0].text, "include the timeout case");
        const planResults = messages.filter(
            (message) => message.role === "toolResult" && message.toolName === "write_plan",
        );
        assertEquals(planResults.length, 1);
        const rejected = planResults[0] as ToolResultMessage;
        assertEquals(rejected.isError, true);
        assertStringIncludes(rejected.details?.reason || "", "include the timeout case");
    });
});

test("^Claude CLI Router exposes triage_report through the MCP lifecycle bridge$", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const callsPath = join(cwd, "mcp-calls-triage.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([
                {
                    name: "runwield_triage_report",
                    arguments: {
                        routingIntent: "QUICK_FIX",
                        complexity: "LOW",
                        summary: "Router can report a bounded Claude CLI bug fix.",
                        sessionName: "claude router tools",
                    },
                },
            ]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "freeform text after triage";

        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ROUTER });
        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ROUTER,
            userRequest: "route this",
        });

        const lines = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(lines[0].args.includes("--allowedTools"), true);
        assertEquals(lines[0].args.includes("runwield_triage_report"), true);
        assertEquals(lines[0].args.includes("mcp__runwield__runwield_triage_report"), true);
        const toolsLine = lines.find((line) => line.mcp?.tools);
        assertEquals(toolsLine.mcp.tools.includes("runwield_triage_report"), true);
        const triage = readLatestTriageOutcome(messages);
        assertEquals(triage?.routingIntent, "QUICK_FIX");
    });
});

test("^Claude CLI root turn abort reaches the subprocess and preserves workflow$", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = "1000";
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: cwd,
        });
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ENGINEER });
        const run = runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "slow",
            dispatchKind: "quick_fix",
        });
        await waitForLogText(logPath, "slow");
        assertEquals(agentTurnControl.abortActive(hostedSession), true);
        const error = await assertRejects(() => run, ClaudeCliBackendError);
        assertEquals(error.kind, "canceled");
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.planName, "quick-fix");
        assertEquals(
            manager
                .getBranch()
                .filter(
                    (entry) => entry.type === "message" && (entry as BranchMessageEntry).message?.role === "assistant",
                ).length,
            0,
        );
        assertEquals(
            manager
                .getBranch()
                .some(
                    (entry) =>
                        entry.type === "custom" &&
                        entry.customType === "runwield.backend_status" &&
                        (entry as BranchCustomEntry).data?.kind === "canceled",
                ),
            true,
        );
        const failedAttempt = readRequestAttemptEntries(manager).findLast((entry) => entry.phase === "failed");
        const backendFailure = manager
            .getBranch()
            .findLast((entry) => entry.type === "custom" && entry.customType === "runwield.backend_status") as
            BranchCustomEntry | undefined;
        assertEquals(failedAttempt?.dispatchKind, "quick_fix");
        assertEquals(failedAttempt?.requestId, backendFailure?.data?.requestId);
        assertEquals(failedAttempt?.attemptId, backendFailure?.data?.attemptId);
        const log = await fsReadFile(logPath, "utf8");
        assertStringIncludes(log, "slow");
    });
});

test("^Claude CLI missing terminal signal leaves workflow waiting like Pi$", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "I need your answer first.";
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: cwd,
        });
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ENGINEER });
        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "question",
        });
        assertEquals(readLatestTaskCompletedOutcome(messages), false);
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.planName, "quick-fix");
        assertEquals(JSON.stringify(manager.getBranch()).includes("I need your answer first."), true);
    });
});

test("^Claude CLI stops before post-terminal output after an accepted signal$", async () => {
    await withClaudeExecutionFixture(async (_home, cwd) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: cwd,
        });
        const callsPath = join(cwd, "mcp-calls-post.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "runwield_task_completed", arguments: { message: "accepted" } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] = "final text";
        process.env["RUNWIELD_CLAUDE_FIXTURE_POST_TERMINAL_TEXT"] = " post-terminal prose";
        await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.ENGINEER });
        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "finish",
        });
        assertEquals(readLatestTaskCompletedOutcome(messages), true);
        const serialized = JSON.stringify(manager.getBranch());
        assertEquals(serialized.includes("post-terminal prose"), false);
        assertEquals(serialized.includes("terminal result did not match"), false);
    });
});

test("Claude CLI caller-supplied review_diff reaches the bridged tool list", async () => {
    await withClaudeExecutionFixture(async (_home, cwd, logPath) => {
        const manager = SessionManager.inMemory(cwd);
        const hostedSession = createHostedSession(cwd, manager);
        const reviewDiffTool = defineTool({
            name: "review_diff",
            label: "Review Diff",
            description: "Return review diff.",
            parameters: Type.Object({}),
            execute() {
                return Promise.resolve({ content: [{ type: "text" as const, text: "diff text" }], details: {} });
            },
        });

        await ensureRootAgentSession({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            customTools: [reviewDiffTool],
        });
        await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.ENGINEER,
            userRequest: "review",
            customTools: [reviewDiffTool],
        });

        const lines = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const toolsLine = lines.find((line) => line.mcp?.tools);
        assertEquals(toolsLine.mcp.tools.includes("review_diff"), true);
    });
});
