import { workflowMetrics } from "@runwield/workflow/metrics";
import { captureForegroundProcess } from "@runwield/resources/process";
import { writeRuntimeExecutableFixture } from "../../../../runtime-executable-fixture.ts";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert, throws } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../assertions.ts";
import { join } from "node:path";
import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withProcessGlobalTestLock } from "../../../../process-global-lock.ts";
import { getNativeModelRegistry } from "@runwield/pi-ai/models";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { HostedSession } from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { UsageReporter } from "@runwield/workflow/usage-reporting";
import { readLatestTaskCompletedOutcome } from "@runwield/session-runtime/host/workflow-results";
import { ClaudeCliBackendError, openClaudeCliExecutionSession } from "@runwield/session-runtime/host/claude-cli";

async function withTempDir(callback: (dir: string) => Promise<void>): Promise<void> {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-claude-backend-"));
    try {
        await callback(dir);
    } finally {
        await fsRm(dir, { recursive: true }).catch(() => undefined);
    }
}

async function installClaudeFixture(binDir: string, logPath: string): Promise<void> {
    await fsMkdir(binDir, { recursive: true });
    const fixturePath = fileURLToPath(new URL("./testing/fake-claude-mcp-client.ts", import.meta.url));
    await writeRuntimeExecutableFixture(join(binDir, "claude"), fixturePath);
    await fsWriteFile(logPath, "");
}

async function withClaudeFixture(callback: (root: string, logPath: string) => Promise<void>): Promise<void> {
    await withProcessGlobalTestLock(async () => {
        const previousPath = process.env["PATH"];
        const previousLog = process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"];
        const previousLaunchLog = process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"];
        const previousOutput = process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"];
        const previousStreamFile = process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"];
        const previousStreamExitCode = process.env["RUNWIELD_CLAUDE_FIXTURE_CAPTURED_STREAM_EXIT_CODE"];
        const previousDescendantMarker = process.env["RUNWIELD_CLAUDE_FIXTURE_DESCENDANT_MARKER"];
        const previousCalls = process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"];
        const previousExitCode = process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"];
        const previousPipeFailure = process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
        const previousStderr = process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"];
        const previousMalformed = process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"];
        const previousSleep = process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"];
        const previousPartialStream = process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_STREAM"];
        const previousPartialChars = process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_CHARS"];
        await withTempDir(async (root) => {
            const binDir = join(root, "bin");
            const logPath = join(root, "fixture.jsonl");
            await installClaudeFixture(binDir, logPath);
            process.env["PATH"] = `${binDir}${delimiter}${previousPath || ""}`;
            process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"] = logPath;
            process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"] = `${logPath}.launches`;
            try {
                await callback(root, logPath);
            } finally {
                if (previousPath === undefined) delete process.env["PATH"];
                else process.env["PATH"] = previousPath;
                if (previousLog === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"] = previousLog;
                if (previousLaunchLog === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"] = previousLaunchLog;
                if (previousOutput === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] = previousOutput;
                if (previousStreamFile === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = previousStreamFile;
                if (previousStreamExitCode === undefined)
                    delete process.env["RUNWIELD_CLAUDE_FIXTURE_CAPTURED_STREAM_EXIT_CODE"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_CAPTURED_STREAM_EXIT_CODE"] = previousStreamExitCode;
                if (previousDescendantMarker === undefined)
                    delete process.env["RUNWIELD_CLAUDE_FIXTURE_DESCENDANT_MARKER"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_DESCENDANT_MARKER"] = previousDescendantMarker;
                if (previousCalls === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = previousCalls;
                if (previousExitCode === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = previousExitCode;
                if (previousPipeFailure === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = previousPipeFailure;
                if (previousStderr === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"] = previousStderr;
                if (previousMalformed === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"] = previousMalformed;
                if (previousSleep === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = previousSleep;
                if (previousPartialStream === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_STREAM"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_STREAM"] = previousPartialStream;
                if (previousPartialChars === undefined) delete process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_CHARS"];
                else process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_CHARS"] = previousPartialChars;
            }
        });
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

test("Claude CLI execution session appends RunWield transcript entries and sends stdin history", async () => {
    await withClaudeFixture(async (root, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] = JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "reply" }] },
            result: "reply",
        });
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "prior" }] });
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
        });
        const messages = await session.runTurn({ userRequest: "now" });
        const log = JSON.parse((await fsReadFile(logPath, "utf8")).trim());
        assertStringIncludes(log.stdin, "USER: prior");
        assertStringIncludes(log.stdin, "USER: now");
        assertStringIncludes(log.promptText, "system");
        assertEquals(messages.at(-1)?.role, "assistant");
        const entries = manager.getBranch();
        assertEquals(entries.filter((entry) => entry.type === "message").length, 3);
        assertEquals(
            entries.some((entry) => entry.type === "custom" && entry.customType === "runwield.execution_backend"),
            true,
        );
        assertEquals(
            entries.some((entry) => entry.type === "model_change"),
            true,
        );
    });
});

test("Claude CLI delivers steering during a turn without a lifecycle tool", async () => {
    await withClaudeFixture(async (root, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = "500";
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        const run = session.runTurn({ userRequest: "start work" });
        await waitForLogText(logPath, "start work");
        const delivery = session.steer("focus on the timeout case");
        assertEquals(session.getSteeringMessages(), ["focus on the timeout case"]);
        await assertRejects(
            async () => {
                await session.clearQueue();
            },
            Error,
            "already sent",
        );
        await delivery;
        const messages = await run;
        assertStringIncludes(await fsReadFile(logPath, "utf8"), "focus on the timeout case");
        assertEquals(session.getSteeringMessages(), []);
        assertEquals(messages.filter((message) => message.role === "user").length, 2);
    });
});

for (const exitCode of [0, 17]) {
    test(
        `Claude CLI preserves pending steering after stdout closes on result and Claude exits ${exitCode}`,
        {
            timeout: 20_000,
        },
        async () => {
            await withClaudeFixture(async (root, logPath) => {
                process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "result-then-stdout-eof";
                process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = String(exitCode);
                const model = getNativeModelRegistry().find("claude-cli", "sonnet");
                assert(model);
                const manager = SessionManager.inMemory(root);
                const session = await openClaudeCliExecutionSession({
                    cwd: root,
                    agentName: "Guide",
                    agentDisplayName: "Guide",
                    finalSystemPrompt: "system",
                    model,
                    sessionManager: manager,
                });
                const run = session.runTurn({ userRequest: "start work" }).catch((error: Error) => error);
                await waitForLogText(logPath, '"waitingForSteering":true');
                const startedAt = performance.now();
                await session.steer("keep this steering");
                const outcome = await run;
                assert(
                    performance.now() - startedAt < 5_000,
                    "stdout EOF must close stdin before the fixture watchdog",
                );
                const log = await fsReadFile(logPath, "utf8");
                assertStringIncludes(log, '"unacknowledgedSteering"');
                assertStringIncludes(log, '"stdinEndedAfterResult":true');
                assertEquals(log.includes('"naturalTimeout"'), false);
                assertEquals(log.includes('"unexpectedInputAfterResult"'), false);
                assertEquals(session.isStreaming, false);
                assertEquals(session.getSteeringMessages(), ["keep this steering"]);
                if (exitCode === 0) {
                    assert(Array.isArray(outcome));
                    const reply = outcome.at(-1);
                    assert(reply?.role === "assistant");
                    assertEquals(reply.content, [{ type: "text", text: "The first turn settled." }]);
                } else {
                    assert(outcome instanceof ClaudeCliBackendError);
                    assertEquals([outcome.kind, outcome.exitCode], ["non_zero_exit", exitCode]);
                    assertEquals(
                        session.getMessages().map((message) => message.role),
                        ["user"],
                    );
                }
                delete process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
                delete process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"];
                await session.runTurn({ userRequest: "continue" });
                assertEquals(session.getSteeringMessages(), []);
                assertEquals(
                    session
                        .getMessages()
                        .filter((message) => message.role === "user")
                        .map((message) => message.content),
                    [
                        [{ type: "text", text: "start work" }],
                        [{ type: "text", text: "continue" }],
                        [{ type: "text", text: "keep this steering" }],
                    ],
                );
            });
        },
    );
}

test(
    "Claude CLI settles when a child lingers after closing stdout and receiving stdin EOF",
    { timeout: 20_000 },
    async () => {
        await withClaudeFixture(async (root, logPath) => {
            process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "linger-after-result";
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            assert(model);
            const manager = SessionManager.inMemory(root);
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Guide",
                agentDisplayName: "Guide",
                finalSystemPrompt: "system",
                model,
                sessionManager: manager,
            });
            const startedAt = performance.now();
            const error = await assertRejects(
                () => session.runTurn({ userRequest: "finish work" }),
                ClaudeCliBackendError,
            );
            assertEquals([error.kind, error.exitCode], ["malformed_stream", null]);
            assert(performance.now() - startedAt < 5_000, "stdout EOF must preempt the fixture's 15-second wait");
            const log = await fsReadFile(logPath, "utf8");
            assertStringIncludes(log, '"stdoutClosedAfterStdin":true');
            assertEquals(log.includes('"naturalTimeout"'), false);
            const launch: { args: string[]; pid: number } = JSON.parse(log.split("\n")[0]);
            assert(Number.isSafeInteger(launch.pid) && launch.pid > 1);
            await assertClaudeProcessStopped(launch.pid);
            const promptFlag = launch.args.indexOf("--append-system-prompt-file");
            assert(promptFlag >= 0);
            await assertRejects(() => fsStat(launch.args[promptFlag + 1]), Error, "ENOENT");
            assertEquals(session.isStreaming, false);
            assertEquals(session.getSteeringMessages(), []);
            assertEquals(
                session.getMessages().map((message) => message.role),
                ["user"],
            );
            assertEquals(
                manager
                    .getBranch()
                    .flatMap((entry) =>
                        entry.type === "custom" && entry.customType === "runwield.backend_status" ? [entry.data] : [],
                    ),
                [{ version: 1, backend: "claude-cli", kind: error.kind, exitCode: null, message: error.message }],
            );
        });
    },
);

test("Claude CLI waits for a late steering acknowledgment while stdout remains open", async () => {
    await withClaudeFixture(async (root, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "result-with-late-ack";
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        assert(model);
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        const run = session.runTurn({ userRequest: "start work" });
        await waitForLogText(logPath, '"waitingForSteering":true');
        await session.steer("acknowledge this steering");
        const messages = await run;
        assertStringIncludes(await fsReadFile(logPath, "utf8"), '"lateAcknowledgment":true');
        assertEquals(session.getSteeringMessages(), []);
        assertEquals(messages.filter((message) => message.role === "user").length, 2);
    });
});

test("Claude CLI preserves duplicate steering queued before subprocess startup", async () => {
    await withClaudeFixture(async (root) => {
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        await session.steer("check timeouts");
        await session.steer("check timeouts");
        const messages = await session.runTurn({ userRequest: "start work" });
        assertEquals(session.getSteeringMessages(), []);
        assertEquals(
            messages.filter((message) => message.role === "user").map((message) => message.content),
            [
                [{ type: "text", text: "start work" }],
                [{ type: "text", text: "check timeouts" }],
                [{ type: "text", text: "check timeouts" }],
            ],
        );
    });
});

test("Claude CLI recalls pending steering without stopping the turn or replaying it", async () => {
    await withClaudeFixture(async (root, logPath) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = "500";
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        const run = session.runTurn({ userRequest: "start work" });
        await waitForLogText(logPath, "start work");
        await session.steer("recall this correction");
        assertEquals(await session.removeSteeringMessage(0), true);
        const messages = await run;
        assertEquals(messages.filter((message) => message.role === "user").length, 1);
        assertEquals(session.getSteeringMessages(), []);
        const consumed = (await fsReadFile(logPath, "utf8")).split("\n").filter((line) => line.includes('"consumed"'));
        assertEquals(consumed, []);
    });
});

test("captured Claude Code 2.1.284 Read stream reaches the execution owner's JSONL", async () => {
    await withClaudeFixture(async (root) => {
        await setCustomSetting("workflowMetrics", true, "project", root);
        process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = fileURLToPath(
            new URL("../../../../fixtures/claude-2.1.284-read-tool-stream.jsonl", import.meta.url),
        );
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
        });
        await session.runTurn({ userRequest: "Read the disposable file." });
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const native = rows.filter((row) => row.callId === "call_fixture_1");
        assertEquals(
            native.map((row) => row.event),
            ["tool_call_started", "tool_call_finished"],
        );
        assertEquals(native[0].toolName, "Read");
        assertEquals(native[1].outcome, "success");
        assertEquals(
            rows.some((row) => row.event === "model_usage" && row.inputTokens === 4 && row.outputTokens === 507),
            true,
        );
        const latency = rows.find((row) => row.event === "response_latency");
        assertEquals(typeof latency?.firstResponseAt, "number");
        assertEquals(latency.firstResponseAt <= latency.firstVisibleTextAt, true);
        assertEquals(JSON.stringify(rows).includes("/fixture/readme.txt"), false);
    });
});

test("truncated Claude stream preserves observed assistant usage on failure", async () => {
    await withClaudeFixture(async (root) => {
        await setCustomSetting("workflowMetrics", true, "project", root);
        const streamPath = join(root, "truncated-stream.jsonl");
        await fsWriteFile(
            streamPath,
            JSON.stringify({
                type: "assistant",
                message: {
                    id: "message-truncated",
                    model: "sonnet",
                    usage: { input_tokens: 22, output_tokens: 0 },
                    content: [{ type: "text", text: "partial" }],
                },
            }) + "\n{bad json}\n",
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = streamPath;
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        await assertRejects(() => session.runTurn({ userRequest: "truncated" }));
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(rows.find((row) => row.event === "execution_finished")?.outcome, "failed");
        assertEquals(rows.find((row) => row.event === "model_usage")?.inputTokens, 22);
    });
});

test("Claude CLI execution session streams thinking and text runtime events live", async () => {
    await withClaudeFixture(async (root) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] = JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "reply" }] },
            result: "reply",
        });
        process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_STREAM"] = "1";
        process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_CHARS"] = "1";
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const hostedSession = new HostedSession({
            id: `hosted-${crypto.randomUUID()}`,
            cwd: root,
            sessionManager: manager as never,
        });
        const events: Array<{ type?: string; delta?: string; messageId?: string; agentName?: string }> = [];
        hostedSession.setEventSink((event: { type?: string; delta?: string; messageId?: string }) =>
            events.push(event),
        );
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "planner",
            agentDisplayName: "Plan Designer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
            hostedSession,
        });
        await session.runTurn({ userRequest: "now" });

        const thinkingDeltas = events.filter((event) => event.type === "assistant_thinking_delta");
        const thinkingEnds = events.filter((event) => event.type === "assistant_thinking_end");
        const textDeltas = events.filter((event) => event.type === "assistant_text_delta");
        assertEquals(thinkingDeltas.map((event) => event.delta).join(""), "thinking about it...");
        assertEquals(thinkingEnds.length, 1);
        // The live text_delta stream events cover "reply"; the later complete `assistant` message
        // must not be re-emitted as a duplicate delta.
        assertEquals(textDeltas.map((event) => event.delta).join(""), "reply");
        assertEquals(
            [...thinkingDeltas, ...thinkingEnds, ...textDeltas].map((event) => event.agentName),
            [...thinkingDeltas, ...thinkingEnds, ...textDeltas].map(() => "Plan Designer"),
        );
        assertEquals(textDeltas.length < "reply".length, true);
        assert(thinkingDeltas.every((event) => event.messageId === thinkingDeltas[0]?.messageId));
        assert(events.indexOf(thinkingEnds[0]) < events.indexOf(textDeltas[0]));
    });
});

test("Claude CLI execution metadata is sanitized", async () => {
    await withClaudeFixture(async (root) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] = JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "safe" }] },
            result: "safe",
        });
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "secret prompt",
            model,
            sessionManager: manager,
        });
        await session.runTurn({ userRequest: "hello" });
        const serialized = JSON.stringify(manager.getBranch().filter((entry) => entry.type === "custom"));
        assertStringIncludes(serialized, "runwield.execution_backend");
        assertEquals(serialized.includes("secret prompt"), false);
        assertEquals(serialized.includes("append-system-prompt-file"), false);
        assertEquals(serialized.includes("RUNWIELD_CLAUDE_FIXTURE"), false);
        assertStringIncludes(serialized, "external-1");
    });
});

test("^Claude CLI MCP config is additive authenticated and ephemeral$", async () => {
    await withClaudeFixture(async (root, logPath) => {
        await setCustomSetting("workflowMetrics", true, "project", root);
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const hostedSession = new HostedSession({
            id: `hosted-${crypto.randomUUID()}`,
            cwd: root,
            sessionManager: manager as never,
        });
        hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: root,
        });
        const taskTool = createTaskCompletedTool({ hostedSession, agentName: "Engineer" });
        const callsPath = join(root, "mcp-calls.json");
        await fsWriteFile(
            callsPath,
            JSON.stringify([{ name: "runwield_task_completed", arguments: { message: "mcp accepted" } }]),
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
            hostedSession,
            bridgedTools: [taskTool],
        });
        const messages = await session.runTurn({ userRequest: "execute" });
        await workflowMetrics.recording.drain();
        const metricRows = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const bridgeCalls = metricRows.filter((row) => ["tool_call_started", "tool_call_finished"].includes(row.event));
        assertEquals(
            bridgeCalls.map((row) => row.event),
            ["tool_call_started", "tool_call_finished"],
        );
        assertEquals(bridgeCalls[0].callId, bridgeCalls[1].callId);
        assertEquals(bridgeCalls[1].outcome, "success");

        const lines = (await fsReadFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const argvLine = lines[0];
        assertEquals(argvLine.args.includes("--mcp-config"), true);
        assertEquals(argvLine.args.includes("--strict-mcp-config"), false);
        const configPath = argvLine.args[argvLine.args.indexOf("--mcp-config") + 1];

        const configLine = lines.find((line) => line.mcp?.config);
        assertEquals(configLine.mcp.config.url.startsWith("http://127.0.0.1:"), true);
        assertEquals(configLine.mcp.config.authHeaderPresent, true);
        if (process.platform !== "win32" && configLine.mcp.config.configMode !== null) {
            assertEquals(configLine.mcp.config.configMode & 0o777, 0o600);
        }
        const authLine = lines.find((line) => line.mcp?.unauthorizedStatus !== undefined);
        assertEquals(authLine.mcp.unauthorizedStatus, 401);
        assertEquals(authLine.mcp.wrongTokenStatus, 401);
        const toolsLine = lines.find((line) => line.mcp?.tools);
        assertEquals(toolsLine.mcp.tools, ["runwield_task_completed"]);
        // The turn outcome is recorded canonically for existing workflow readers.
        assertEquals(readLatestTaskCompletedOutcome(messages), true);
        const branch = manager.getBranch();
        assertEquals(
            branch.some((entry) => entry.type === "custom" && entry.customType === "runwield.task_completion"),
            true,
        );

        // Config file and loopback listener are gone after the turn.
        await assertRejects(() => fsStat(configPath), Error, "ENOENT");
        await assertRejects(() => fetch(configLine.mcp.config.url), TypeError);
    });
});

test("^Claude CLI missing executable fails before workflow mutation$", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPath = process.env["PATH"];
        await withTempDir(async (root) => {
            const emptyBin = join(root, "empty-bin");
            await fsMkdir(emptyBin);
            process.env["PATH"] = emptyBin;
            try {
                const model = getNativeModelRegistry().find("claude-cli", "sonnet");
                if (!model) throw new Error("missing claude model");
                const manager = SessionManager.inMemory(root);
                const hostedSession = new HostedSession({
                    id: `hosted-${crypto.randomUUID()}`,
                    cwd: root,
                    sessionManager: manager as never,
                });
                hostedSession.setActiveExecutionWorkflow({
                    planName: "plan",
                    triageMeta: { classification: "PLANNED_CHANGE" },
                    executionAgent: "engineer",
                    executionStarted: true,
                    executionCwd: root,
                });
                const session = await openClaudeCliExecutionSession({
                    cwd: root,
                    agentName: "Engineer",
                    agentDisplayName: "Engineer",
                    finalSystemPrompt: "system",
                    model,
                    sessionManager: manager,
                    hostedSession,
                });
                const error = await assertRejects(
                    () => session.runTurn({ userRequest: "do it" }),
                    ClaudeCliBackendError,
                    "Claude Code",
                );
                assertEquals(error.kind, "missing_executable");
                assertEquals(manager.getBranch().filter((entry) => entry.type === "message").length, 0);
                assertEquals(hostedSession.getActiveExecutionWorkflow()?.planName, "plan");
                assertEquals(
                    manager
                        .getBranch()
                        .some(
                            (entry) =>
                                entry.type === "custom" &&
                                entry.customType === "runwield.backend_status" &&
                                (entry as { data?: { kind?: string } }).data?.kind === "missing_executable",
                        ),
                    true,
                );
            } finally {
                if (previousPath === undefined) delete process.env["PATH"];
                else process.env["PATH"] = previousPath;
            }
        });
    });
});

test("^Claude CLI auth failure is a sanitized visible non-zero exit$", async () => {
    await withClaudeFixture(async (root) => {
        process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = "1";
        process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"] =
            "not signed in\nAuthorization: Bearer secret-token\nSee https://secret.example/login\n";
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const hostedSession = new HostedSession({
            id: `hosted-${crypto.randomUUID()}`,
            cwd: root,
            sessionManager: manager as never,
        });
        const events: string[] = [];
        hostedSession.setEventSink((event) => {
            if (event.type === "system_status" && "level" in event && event.level) events.push(event.level);
        });
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
            hostedSession,
        });
        const error = await assertRejects(() => session.runTurn({ userRequest: "auth" }), ClaudeCliBackendError);
        assertEquals(error.kind, "auth_failed");
        assertStringIncludes(error.message, "Claude Code authentication failed");
        assertEquals(error.message.includes("secret-token"), false);
        assertEquals(error.message.includes("https://secret.example"), false);
        const statusEntries = manager
            .getBranch()
            .filter((entry) => entry.type === "custom" && entry.customType === "runwield.backend_status") as Array<{
            data?: { kind?: string; message?: string; exitCode?: number | null };
        }>;
        assertEquals(statusEntries.length, 1);
        assertEquals(statusEntries[0].data?.kind, "auth_failed");
        assertEquals(statusEntries[0].data?.exitCode, 1);
        const serialized = JSON.stringify(manager.getBranch());
        assertEquals(serialized.includes("secret-token"), false);
        assertEquals(serialized.includes("Authorization"), false);
        assertEquals(events.includes("error"), true);
    });
});

for (const { pipeFailure, stderr, kind, exitCode } of [
    { pipeFailure: "before-input", stderr: "not signed in", kind: "auth_failed", exitCode: 23 },
    {
        pipeFailure: "before-input",
        stderr: "Anthropic profile login expired · Re-authenticate your Anthropic profile",
        kind: "auth_failed",
        exitCode: 17,
    },
    {
        pipeFailure: "before-input",
        stderr: "Not signed in. Please run /login",
        kind: "auth_failed",
        exitCode: 0,
    },
    { pipeFailure: "close-stdout", stderr: "not signed in", kind: "auth_failed", exitCode: 23 },
    { pipeFailure: "close-stdout", stderr: "fixture unavailable", kind: "non_zero_exit", exitCode: 41 },
] as const) {
    test(`Claude CLI preserves ${kind} and exit ${exitCode} after ${pipeFailure}`, async () => {
        await withClaudeFixture(async (root, logPath) => {
            process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = pipeFailure;
            process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = String(exitCode);
            process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"] = stderr;
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            assert(model);
            const manager = SessionManager.inMemory(root);
            if (pipeFailure === "before-input") {
                manager.appendMessage({ role: "user", timestamp: Date.now(), content: "A".repeat(3_000_000) });
            }
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Engineer",
                agentDisplayName: "Engineer",
                finalSystemPrompt: "system",
                model,
                sessionManager: manager,
            });
            const error = await assertRejects(
                () => session.runTurn({ userRequest: "continue" }),
                ClaudeCliBackendError,
            );
            assertEquals([error.kind, error.exitCode], [kind, exitCode]);
            assertStringIncludes(error.message, stderr);
            const statuses = manager
                .getBranch()
                .flatMap((entry) =>
                    entry.type === "custom" && entry.customType === "runwield.backend_status" ? [entry.data] : [],
                );
            assertEquals(statuses, [
                {
                    version: 1,
                    backend: "claude-cli",
                    kind,
                    exitCode,
                    message:
                        kind === "auth_failed"
                            ? "Claude Code authentication failed. Sign in to Claude Code, then retry this turn."
                            : "Claude Code exited before completing the turn.",
                },
            ]);
            if (pipeFailure === "before-input") assertEquals(await fsReadFile(logPath, "utf8"), "");
            assertEquals(session.isStreaming, false);
        });
    });
}

test("^Claude CLI structured limit failure shows Claude's message$", async () => {
    await withClaudeFixture(async (root) => {
        const limitMessage = "You've hit your monthly spend limit · raise it at claude.ai/settings/usage";
        process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] = JSON.stringify({ result: limitMessage, isError: true });
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const manager = SessionManager.inMemory(root);
        const hostedSession = new HostedSession({
            id: `hosted-${crypto.randomUUID()}`,
            cwd: root,
            sessionManager: manager as never,
        });
        const events: string[] = [];
        hostedSession.setEventSink((event) => {
            if (event.type === "system_status" && "message" in event && typeof event.message === "string") {
                events.push(event.message);
            }
        });
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
            hostedSession,
        });

        const error = await assertRejects(() => session.runTurn({ userRequest: "continue" }), ClaudeCliBackendError);

        assertEquals(error.kind, "non_zero_exit");
        assertEquals(error.message, limitMessage);
        const statusEntries = manager
            .getBranch()
            .filter((entry) => entry.type === "custom" && entry.customType === "runwield.backend_status") as Array<{
            data?: { message?: string };
        }>;
        assertEquals(statusEntries.length, 1);
        assertEquals(statusEntries[0].data?.message, limitMessage);
        assertEquals(events.includes(limitMessage), true);
    });
});

/** A killed Unix process can remain in the process table while its parent reaps it. */
async function assertClaudeProcessStopped(pid: number): Promise<void> {
    if (process.platform === "win32") {
        throws(() => process.kill(pid, 0), { code: "ESRCH" });
        return;
    }
    const deadline = performance.now() + 1_000;
    for (;;) {
        const probe = await captureForegroundProcess("/bin/ps", {
            args: ["-o", "stat=", "-p", String(pid)],
            cwd: tmpdir(),
        });
        const state = new TextDecoder().decode(probe.stdout).trim();
        const diagnostic = new TextDecoder().decode(probe.stderr).trim();
        if (probe.code === 1 && state === "" && diagnostic === "") return; // No matching PID.
        assert(
            probe.success && state !== "",
            `Could not read process ${pid} state: ${diagnostic || `ps exit ${probe.code}`}`,
        );
        if (state.startsWith("Z")) return;
        // macOS can show ?E while exit is still in progress. Wait for a definite result.
        assert(
            process.platform === "darwin" && state === "?E" && performance.now() < deadline,
            `Owned process ${pid} did not exit: ${state}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

/** Check the real process, its private files, and its bound bridge after the turn becomes idle. */
async function assertClaudeFixtureReleased(logPath: string): Promise<void> {
    interface ClaudeFixtureLogEntry {
        args?: string[];
        pid?: number;
        mcp?: { config?: { url: string } };
    }
    const rows: ClaudeFixtureLogEntry[] = (await fsReadFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const launch = rows.find((row) => row.args);
    assert(launch?.args && launch.pid);
    const { args, pid } = launch;
    await assertClaudeProcessStopped(pid);
    for (const flag of ["--append-system-prompt-file", "--mcp-config"]) {
        const index = args.indexOf(flag);
        assert(index >= 0);
        await assertRejects(() => fsStat(args[index + 1]), Error, "ENOENT");
    }
    const bridgeUrl = rows.find((row) => row.mcp?.config)?.mcp?.config?.url;
    assert(bridgeUrl);
    await assertRejects(() => fetch(bridgeUrl), TypeError);
}

for (const cancellation of [
    "immediate abort",
    "immediate dispose",
    "already-aborted oversized request",
    "after spawn",
] as const) {
    test(`Claude CLI settles ${cancellation} once as a typed cancellation`, async () => {
        await withClaudeFixture(async (root, logPath) => {
            await setCustomSetting("workflowMetrics", true, "project", root);
            process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"] = "15000";
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            assert(model);
            const manager = SessionManager.inMemory(root);
            const statuses: string[] = [];
            const hostedSession = new HostedSession({
                id: `hosted-${crypto.randomUUID()}`,
                cwd: root,
                sessionManager: manager,
                eventSink(event) {
                    if (event.type === RuntimeEventTypes.SYSTEM_STATUS) statuses.push(event.message);
                },
            });
            const tool = defineTool({
                name: "read_fixture",
                label: "Read fixture",
                description: "Read the disposable test state.",
                parameters: Type.Object({}),
                execute: () => Promise.resolve({ content: [{ type: "text", text: "fixture" }], details: {} }),
            });
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Engineer",
                agentDisplayName: "Engineer",
                finalSystemPrompt: "system",
                model: cancellation === "already-aborted oversized request" ? { ...model, contextWindow: 8 } : model,
                sessionManager: manager,
                hostedSession,
                bridgedTools: [tool],
            });
            const matchingTempFiles = async () =>
                (await fsReaddir(tmpdir())).filter((file) => /^runwield-claude-(?:system|mcp)-/.test(file)).sort();
            const before = await matchingTempFiles();
            const requestId = crypto.randomUUID();
            const failure = assertRejects(
                () =>
                    session.runTurn({
                        userRequest: "cancel this turn",
                        requestId,
                        ...(cancellation === "already-aborted oversized request"
                            ? { signal: AbortSignal.abort("stop now"), requireContextFit: true }
                            : {}),
                    }),
                ClaudeCliBackendError,
            );
            if (cancellation === "immediate abort") session.abort();
            if (cancellation === "immediate dispose") session.dispose();
            let abortStartedAt: number | undefined;
            if (cancellation === "after spawn") {
                await waitForLogText(logPath, '"sleepStarted":true');
                abortStartedAt = performance.now();
                session.abort();
            }
            const error = await failure;
            if (abortStartedAt !== undefined) {
                assert(performance.now() - abortStartedAt < 5_000, "abort must preempt the fixture's 15-second wait");
                assertEquals((await fsReadFile(logPath, "utf8")).includes('"naturalTimeout"'), false);
            }
            assertEquals(error.kind, "canceled");
            assertEquals(session.isStreaming, false);
            const statusEntries = manager
                .getBranch()
                .flatMap((entry) =>
                    entry.type === "custom" && entry.customType === "runwield.backend_status" ? [entry.data] : [],
                );
            assertEquals(statusEntries, [
                {
                    version: 1,
                    backend: "claude-cli",
                    kind: "canceled",
                    exitCode: error.exitCode,
                    message: error.message,
                    requestId,
                },
            ]);
            assertEquals(statuses, [error.message]);
            if (cancellation === "after spawn") {
                assertEquals(await fsReadFile(`${logPath}.launches`, "utf8"), "started\n");
                await assertClaudeFixtureReleased(logPath);
            } else {
                assertEquals(error.exitCode, null);
                await assertRejects(() => fsStat(`${logPath}.launches`), Error, "ENOENT");
                assertEquals(await fsReadFile(logPath, "utf8"), "");
                assertEquals(session.getMessages(), []);
            }
            assertEquals(await matchingTempFiles(), before);
            const records = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
                .trim()
                .split("\n")
                .map((line): { event: string; reason?: string; outcome?: string; requestId?: string } =>
                    JSON.parse(line),
                )
                .filter((row) => row.event === "execution_finished");
            assertEquals(
                records.map((row) => [row.requestId, row.outcome, row.reason]),
                [[requestId, "canceled", "canceled"]],
            );
        });
    });
}

for (const failure of ["malformed line", "stdout closed before result"] as const) {
    test(`Claude CLI stays busy until the child and bridge settle after ${failure}`, async () => {
        await withClaudeFixture(async (root, logPath) => {
            process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"] = "15000";
            if (failure === "stdout closed before result")
                process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "close-stdout";
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            if (!model) throw new Error("missing claude model");
            const manager = SessionManager.inMemory(root);
            const hostedSession = new HostedSession({
                id: `hosted-${crypto.randomUUID()}`,
                cwd: root,
                sessionManager: manager as never,
            });
            hostedSession.setActiveExecutionWorkflow({
                planName: "quick-fix",
                triageMeta: { classification: "QUICK_FIX" },
                executionAgent: "engineer",
                executionStarted: true,
                executionCwd: root,
            });
            const taskTool = createTaskCompletedTool({ hostedSession, agentName: "Engineer" });
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Engineer",
                agentDisplayName: "Engineer",
                finalSystemPrompt: "system",
                model,
                sessionManager: manager,
                hostedSession,
                bridgedTools: [taskTool],
            });
            const busyDuringFailure: boolean[] = [];
            hostedSession.setEventSink((event) => {
                if (event.type === RuntimeEventTypes.SYSTEM_STATUS) {
                    queueMicrotask(() => busyDuringFailure.push(session.isStreaming));
                }
            });
            const error = await assertRejects(
                () => session.runTurn({ userRequest: "malformed" }),
                ClaudeCliBackendError,
            );
            assertEquals([error.kind, error.exitCode], ["malformed_stream", null]);
            const entries = manager.getBranch();
            assertEquals(
                entries.some(
                    (entry) =>
                        entry.type === "custom" &&
                        entry.customType === "runwield.backend_status" &&
                        (entry as { data?: { kind?: string } }).data?.kind === "malformed_stream",
                ),
                true,
            );
            assertEquals(busyDuringFailure, [true]);
            assertEquals(session.isStreaming, false);
            assertEquals((await fsReadFile(logPath, "utf8")).includes('"naturalTimeout"'), false);
            await assertClaudeFixtureReleased(logPath);
        });
    });
}

/** Configure a captured stdout stream and a genuine child exit code. */
async function writeClaudeStreamFixture(root: string, frames: string[], exitCode: number): Promise<void> {
    const path = join(root, "frames.jsonl");
    await fsWriteFile(path, frames.length ? `${frames.join("\n")}\n` : "");
    process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = path;
    process.env["RUNWIELD_CLAUDE_FIXTURE_CAPTURED_STREAM_EXIT_CODE"] = String(exitCode);
}

test("Claude CLI retires a child that closes stdout while a large replay is blocked", { timeout: 20_000 }, async () => {
    await withClaudeFixture(async (root, logPath) => {
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        assert(model);
        const manager = SessionManager.inMemory(root);
        const replay = "A".repeat(3_000_000);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: replay });
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
        });
        process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "close-before-input";
        const startedAt = performance.now();
        const error = await assertRejects(
            () => session.runTurn({ userRequest: "blocked request" }),
            ClaudeCliBackendError,
        );
        assertEquals([error.kind, error.exitCode], ["malformed_stream", null]);
        assert(performance.now() - startedAt < 5_000, "stdout EOF must preempt the fixture's 15-second wait");
        const log = await fsReadFile(logPath, "utf8");
        assertStringIncludes(log, '"stdoutCloseBeforeInput":true');
        assertEquals(log.includes('"naturalTimeout"'), false);
        const pid = Number(log.match(/"pid":(\d+)/)?.[1]);
        assert(Number.isSafeInteger(pid) && pid > 1);
        await assertClaudeProcessStopped(pid);
        assertEquals(session.getMessages().length, 1);
        assertEquals(session.isStreaming, false);

        delete process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
        const messages = await session.runTurn({ userRequest: "retry the request" });
        assertEquals(
            messages.map((message) => message.role),
            ["user", "user", "assistant"],
        );
        assertEquals(session.isStreaming, false);
    });
});

interface ClaudeFailureFixture {
    label: string;
    frames: string[];
    exitCode: number;
    kind: "malformed_stream" | "auth_failed" | "non_zero_exit";
    recordedCode: number | null;
    beforeInput?: boolean;
    stderr?: string;
}

const claudeFailureFixtures: ClaudeFailureFixture[] = [
    {
        label: "numeric terminal result",
        frames: ['{"type":"result","result":123}'],
        exitCode: 0,
        kind: "malformed_stream",
        recordedCode: null,
    },
    {
        label: "assistant authentication failure",
        frames: ['{"type":"assistant","error":"authentication_failed","message":{"content":[]}}'],
        exitCode: 1,
        kind: "auth_failed",
        recordedCode: 1,
    },
    {
        label: "assistant authentication failure after an input pipe break",
        frames: ['{"type":"assistant","error":"authentication_failed","message":{"content":[]}}'],
        exitCode: 23,
        kind: "auth_failed",
        recordedCode: 23,
        beforeInput: true,
    },
    {
        label: "assistant login wording without a structured error after an input pipe break",
        frames: [
            '{"type":"assistant","message":{"content":[{"type":"text","text":"Authentication failed is its normal label."}]}}',
        ],
        exitCode: 23,
        kind: "non_zero_exit",
        recordedCode: 23,
        beforeInput: true,
    },
    {
        label: "assistant authentication failure with zero exit and no visible content",
        frames: ['{"type":"assistant","error":"authentication_failed","message":{"content":[]}}'],
        exitCode: 0,
        kind: "auth_failed",
        recordedCode: 0,
    },
    {
        label: "assistant authentication failure with zero exit and visible content",
        frames: [
            '{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"A sign-in is required."}]}}',
        ],
        exitCode: 0,
        kind: "auth_failed",
        recordedCode: 0,
    },
    {
        label: "SDK result with literal authentication failed",
        frames: [
            '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Authentication failed"]}',
        ],
        exitCode: 1,
        kind: "auth_failed",
        recordedCode: 1,
    },
    {
        label: "SDK result authentication failure",
        frames: [
            '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Not signed in. Please run /login"]}',
        ],
        exitCode: 1,
        kind: "auth_failed",
        recordedCode: 1,
    },
    {
        label: "stderr authentication after visible output without a terminal result",
        frames: ['{"type":"assistant","message":{"content":[{"type":"text","text":"Preparing the response."}]}}'],
        stderr: "Not signed in. Please run /login",
        exitCode: 0,
        kind: "auth_failed",
        recordedCode: 0,
    },
    {
        label: "SDK cloud credential error with zero exit and no terminal result",
        frames: [
            '{"type":"assistant","error":"cloud_credential_error","message":{"content":[{"type":"text","text":"Could not load Google Cloud credentials · invalid_grant"}]}}',
        ],
        exitCode: 0,
        kind: "auth_failed",
        recordedCode: 0,
    },
    {
        label: "Anthropic API authentication error on stderr after a partial reply",
        frames: ['{"type":"assistant","message":{"content":[{"type":"text","text":"Preparing."}]}}'],
        stderr: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
        exitCode: 0,
        kind: "auth_failed",
        recordedCode: 0,
    },
    {
        label: "Anthropic permission error whose message mentions authentication",
        frames: ['{"type":"assistant","message":{"content":[{"type":"text","text":"Preparing."}]}}'],
        stderr: 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"access denied after authentication failed for an upstream tool"}}',
        exitCode: 1,
        kind: "non_zero_exit",
        recordedCode: 1,
    },
    {
        label: "SDK credential expiry",
        frames: [
            '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Your OAuth token has expired"]}',
        ],
        exitCode: 1,
        kind: "auth_failed",
        recordedCode: 1,
    },
    {
        label: "SDK tool deadline expiry",
        frames: [
            '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Tool execution deadline expired"]}',
        ],
        exitCode: 1,
        kind: "non_zero_exit",
        recordedCode: 1,
    },
    {
        label: "missing result with a genuine zero exit",
        frames: [],
        exitCode: 0,
        kind: "malformed_stream",
        recordedCode: 0,
    },
];

for (const scenario of claudeFailureFixtures) {
    test(`Claude CLI records ${scenario.label} as a typed failure`, async () => {
        await withClaudeFixture(async (root, logPath) => {
            await writeClaudeStreamFixture(root, scenario.frames, scenario.exitCode);
            if (scenario.stderr) process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"] = scenario.stderr;
            if (scenario.beforeInput) {
                process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"] = "before-input";
                process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"] = String(scenario.exitCode);
            }
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            assert(model);
            const manager = SessionManager.inMemory(root);
            const replay = "A".repeat(3_000_000);
            if (scenario.beforeInput) {
                manager.appendMessage({ role: "user", timestamp: Date.now(), content: replay });
            }
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Engineer",
                agentDisplayName: "Engineer",
                finalSystemPrompt: "system",
                model,
                sessionManager: manager,
            });
            const error = await assertRejects(
                () => session.runTurn({ userRequest: "continue" }),
                ClaudeCliBackendError,
            );
            assertEquals([error.kind, error.exitCode], [scenario.kind, scenario.recordedCode]);
            const statuses = manager
                .getBranch()
                .flatMap((entry) =>
                    entry.type === "custom" && entry.customType === "runwield.backend_status" ? [entry.data] : [],
                );
            assertEquals(statuses, [
                {
                    version: 1,
                    backend: "claude-cli",
                    kind: error.kind,
                    exitCode: error.exitCode,
                    message: error.message,
                },
            ]);
            assertEquals(
                session.getMessages().map((message) => message.role),
                ["user"],
            );
            if (scenario.beforeInput) {
                assertEquals(await fsReadFile(logPath, "utf8"), "");
                const original = session.getMessages()[0];
                assert(original?.role === "user");
                assertEquals(original.content, replay);
            }
            assertEquals(session.isStreaming, false);
        });
    });
}

test("Claude CLI preserves empty SDK success and authentication wording in ordinary content", async () => {
    await withClaudeFixture(async (root) => {
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        assert(model);
        const manager = SessionManager.inMemory(root);
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: manager,
        });
        await writeClaudeStreamFixture(
            root,
            [
                '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"fixture","name":"Read","input":{}}]}}',
                '{"type":"result","subtype":"success","is_error":false,"result":""}',
            ],
            0,
        );
        const empty = (await session.runTurn({ userRequest: "Read the fixture." })).at(-1);
        assert(empty?.role === "assistant");
        assertEquals(empty.content, [{ type: "text", text: "" }]);
        const text = "The app displays Not signed in and prompts users to run /login.";
        await writeClaudeStreamFixture(
            root,
            [
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
                JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }),
            ],
            0,
        );
        const prose = (await session.runTurn({ userRequest: "What does Not signed in mean?" })).at(-1);
        assert(prose?.role === "assistant");
        assertEquals(prose.content, [{ type: "text", text }]);
    });
});

test(
    "Claude CLI settles its owned group after a successful leader exit",
    {
        skip: !["darwin", "linux"].includes(process.platform),
    },
    async () => {
        await withClaudeFixture(async (root, logPath) => {
            const marker = join(root, "descendant-marker");
            process.env["RUNWIELD_CLAUDE_FIXTURE_DESCENDANT_MARKER"] = marker;
            await writeClaudeStreamFixture(root, ['{"type":"result","subtype":"success","result":""}'], 0);
            const model = getNativeModelRegistry().find("claude-cli", "sonnet");
            assert(model);
            const session = await openClaudeCliExecutionSession({
                cwd: root,
                agentName: "Engineer",
                agentDisplayName: "Engineer",
                finalSystemPrompt: "system",
                model,
                sessionManager: SessionManager.inMemory(root),
            });
            await session.runTurn({ userRequest: "Run the fixture." });
            assertEquals(session.isStreaming, false);
            const log = await fsReadFile(logPath, "utf8");
            const descendantPid = Number(log.match(/"descendantPid":(\d+)/)?.[1]);
            assert(Number.isSafeInteger(descendantPid) && descendantPid > 1);
            await assertClaudeProcessStopped(descendantPid);
            assertEquals(await fsReadFile(marker, "utf8"), "started");
        });
    },
);

test("Claude owner counts an MCP bridge call once when its alias also appears in native stream", async () => {
    await withClaudeFixture(async (root) => {
        await setCustomSetting("workflowMetrics", true, "project", root);
        const callsPath = join(root, "calls.json");
        await fsWriteFile(callsPath, JSON.stringify([{ name: "read_fixture", arguments: { value: "PRIVATE-ARG" } }]));
        process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"] = callsPath;
        const streamPath = join(root, "overlap.jsonl");
        await fsWriteFile(
            streamPath,
            [
                {
                    type: "assistant",
                    message: {
                        content: [
                            {
                                type: "tool_use",
                                id: "stream-alias",
                                name: "mcp__runwield__read_fixture",
                                input: { value: "PRIVATE-ARG" },
                            },
                            {
                                type: "tool_use",
                                id: "native-read",
                                name: "Read",
                                input: { file_path: "/private/file" },
                            },
                        ],
                    },
                },
                {
                    type: "user",
                    message: {
                        content: [
                            { type: "tool_result", tool_use_id: "stream-alias", content: "PRIVATE-RESULT" },
                            { type: "tool_result", tool_use_id: "native-read", content: "PRIVATE-RESULT" },
                        ],
                    },
                },
                { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
                { type: "result", result: "done", usage: { input_tokens: 2, output_tokens: 1 } },
            ]
                .map((line) => JSON.stringify(line))
                .join("\n") + "\n",
        );
        process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = streamPath;
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        if (!model) throw new Error("missing claude model");
        const tool = defineTool({
            name: "read_fixture",
            label: "Read Fixture",
            description: "Read fixture",
            parameters: Type.Object({ value: Type.String() }),
            execute: () =>
                Promise.resolve({ content: [{ type: "text" as const, text: "PRIVATE-RESULT" }], details: {} }),
        });
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "Guide",
            agentDisplayName: "Guide",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
            bridgedTools: [tool],
        });
        await session.runTurn({ userRequest: "Read fixture." });
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const started = rows.filter((row) => row.event === "tool_call_started");
        assertEquals(started.map((row) => row.toolName).sort(), ["Read", "read_fixture"]);
        assertEquals(rows.filter((row) => row.event === "tool_call_finished").length, 2);
        assertEquals(rows.find((row) => row.event === "execution_finished")?.callCount, 2);
        assertEquals(
            rows.some((row) => row.callId === "stream-alias"),
            false,
        );
        assertEquals(JSON.stringify(rows).includes("PRIVATE-"), false);
    });
});

test("two Claude results persist once each and report only turn usage and cost deltas", async () => {
    await withClaudeFixture(async (root) => {
        await setCustomSetting("workflowMetrics", true, "project", root);
        const text = [
            {
                type: "result",
                result: "",
                usage: {
                    input_tokens: 3,
                    output_tokens: 4,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                },
                total_cost_usd: 0.25,
                modelUsage: { sonnet: { inputTokens: 300, outputTokens: 400, costUSD: 25 } },
            },
            {
                type: "result",
                result: "",
                usage: {
                    input_tokens: 5,
                    output_tokens: 6,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                },
                total_cost_usd: 0.75,
                modelUsage: { sonnet: { inputTokens: 800, outputTokens: 1000, costUSD: 75 } },
            },
        ]
            .map((row) => JSON.stringify(row))
            .join("\n");
        const streamPath = join(root, "two-results.jsonl");
        await fsWriteFile(streamPath, text);
        process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"] = streamPath;
        const model = getNativeModelRegistry().find("claude-cli", "sonnet");
        assert(model);
        const session = await openClaudeCliExecutionSession({
            cwd: root,
            agentName: "engineer",
            agentDisplayName: "Engineer",
            finalSystemPrompt: "system",
            model,
            sessionManager: SessionManager.inMemory(root),
        });
        await session.runTurn({ userRequest: "Check the result." });
        await workflowMetrics.recording.drain();
        const project = workflowMetrics.projects.inspect(root);
        assert(project);
        const rows = (await fsReadFile(project.journalPath, "utf8"))
            .trim()
            .split("\n")
            .map((line): { event: string; sourceId?: string } => JSON.parse(line))
            .filter((row) => row.event === "model_usage");
        assertEquals(
            rows.map((row) => row.sourceId),
            ["claude_turn_total:1", "claude_model_0:1", "claude_turn_total:2", "claude_model_0:2"],
        );
        const day = new Date().toISOString().slice(0, 10);
        const end = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
        const report = new UsageReporter().query([root], { start: day, end }, "UTC");
        assertEquals(report.totals.tokens.value, 18);
        assertEquals(report.totals.reportedCostUsd.value, 0.75);
        assertEquals(report.projects[0].coverage.overlappingUsage, 2);
    });
});
