import { text as readStreamText } from "node:stream/consumers";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import process from "node:process";
import { appendFileSync, closeSync, writeSync } from "node:fs";
import { readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
/**
 * @module shared/session/backends/claude-cli/testing/fake-claude-mcp-client
 *
 * Test-only fake `claude` executable body. The test fixtures install a tiny
 * `claude` shim on PATH that execs this script with the real argv, so module
 * resolution (including the real MCP SDK client) runs from the workspace
 * instead of a temp dir.
 *
 * Non-MCP mode reproduces the old inline fixture exactly: it logs the argv,
 * stdin, and appended system prompt, then emits a stream-json assistant
 * message plus result line.
 *
 * MCP mode (when `--mcp-config` is present) additionally reads the generated
 * Claude MCP config, connects a real MCP SDK client over loopback HTTP with
 * the config's Bearer token, lists the advertised tools, and executes the
 * calls described by `RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS` (a JSON array of
 * `{ name, arguments }`). Everything is appended to the fixture log as JSON
 * lines for the test to assert against.
 */

import { Client } from "@modelcontextprotocol/sdk/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";

interface FixtureMcpCall {
    name: string;
    arguments?: JsonObject;
}

/** Concrete JSON value shape for fixture log entries. */
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
interface JsonObject {
    [key: string]: JsonValue;
}

interface StringMap {
    [key: string]: string;
}

interface McpServerConfig {
    url?: string;
    headers?: StringMap;
}

interface McpServerMap {
    [key: string]: McpServerConfig;
}

interface ClaudeMcpConfig {
    mcpServers?: McpServerMap;
}

interface ToolResultContentBlock {
    type: string;
    text?: string;
}

interface FixtureOutput {
    isError?: boolean;
    result?: string;
}

async function readTextFile(path: string | undefined): Promise<string> {
    if (!path) return "";
    try {
        return await fsReadFile(path, "utf8");
    } catch {
        return "";
    }
}

async function appendLogLine(entry: JsonObject): Promise<void> {
    const logPath = process.env["RUNWIELD_CLAUDE_FIXTURE_LOG"];
    if (!logPath) return;
    await fsWriteFile(logPath, JSON.stringify(entry) + "\n", { flag: "a" });
}

async function runMcpCalls(configPath: string): Promise<void> {
    const config = JSON.parse(await readTextFile(configPath)) as ClaudeMcpConfig;
    const server = config.mcpServers?.runwield;
    if (!server?.url) {
        await appendLogLine({ mcp: { error: "missing runwield mcp server in config" } });
        return;
    }
    let configMode: number | null = null;
    try {
        configMode = (await fsStat(configPath)).mode;
    } catch {
        // Mode unavailable on this platform.
    }
    await appendLogLine({
        mcp: {
            config: {
                url: server.url,
                authHeaderPresent: typeof server.headers?.Authorization === "string",
                configMode,
            },
        },
    });
    const unauthorized = await fetch(server.url, { method: "POST", body: "{}" });
    const wrongToken = await fetch(server.url, {
        method: "POST",
        headers: { Authorization: "Bearer not-the-token" },
        body: "{}",
    });
    await appendLogLine({ mcp: { unauthorizedStatus: unauthorized.status, wrongTokenStatus: wrongToken.status } });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
            headers: {
                ...(server.headers ? server.headers : {}),
            },
        },
    });
    const client = new Client({ name: "runwield-claude-fixture", version: "1.0.0" });
    try {
        await client.connect(transport);
        const listed = await client.listTools();
        await appendLogLine({ mcp: { tools: listed.tools.map((tool) => tool.name) } });
        const callsJson = await readTextFile(process.env["RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"]);
        const calls = (callsJson ? JSON.parse(callsJson) : []) as FixtureMcpCall[];
        const results: JsonValue[] = [];
        for (const call of calls) {
            let response: JsonObject;
            try {
                const result = await client.callTool({
                    name: call.name,
                    arguments: call.arguments ?? {},
                });
                response = {
                    name: call.name,
                    isError: result.isError === true,
                    text: extractCallResultText(result.content as ToolResultContentBlock[]),
                };
            } catch (error) {
                response = {
                    name: call.name,
                    isError: true,
                    error: error instanceof Error ? error.message : String(error),
                };
            }
            // A later terminal tool call can stop Claude before the batch finishes.
            await appendLogLine({ mcp: { response } });
            results.push(response);
        }
        await appendLogLine({ mcp: { calls: results } });
    } finally {
        try {
            await client.close();
        } catch {
            // Transport teardown best-effort.
        }
        try {
            await transport.close();
        } catch {
            // Transport teardown best-effort.
        }
    }
}

function extractCallResultText(content: ToolResultContentBlock[]): string {
    if (!Array.isArray(content)) return "";
    return content
        .flatMap((block) => {
            if (block.type !== "text") return [];
            return typeof block.text === "string" ? [block.text] : [];
        })
        .join("\n");
}

async function sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

try {
    process.on("SIGTERM", () => {
        if (Number(process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"]) > 1) return;
        appendLogLine({ signal: "SIGTERM" }).finally(() => process.exit(143));
    });
} catch {
    // Signal listeners are unavailable on some platforms.
}

function exitWithDiagnostics(code: string): never {
    writeSync(2, process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"] || "fixture stderr");
    process.exit(Number.parseInt(code, 10));
}

/** Start a bounded descendant that can outlive Claude without holding a protocol pipe. */
async function startLingeringDescendant(marker: string): Promise<void> {
    const descendant = spawn(
        "/bin/sh",
        ["-c", 'printf "started" > "$1"; /bin/sleep 15; printf "natural exit" >> "$1"', "claude-descendant", marker],
        { stdio: "ignore" },
    );
    descendant.unref();
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (await readTextFile(marker)) {
            await appendLogLine({ descendantPid: descendant.pid ?? null });
            return;
        }
        await sleep(10);
    }
    throw new Error("Claude fixture descendant did not start");
}

async function main(): Promise<void> {
    const launchLog = process.env["RUNWIELD_CLAUDE_FIXTURE_LAUNCH_LOG"];
    if (launchLog) appendFileSync(launchLog, "started\n");
    const pipeFailure = process.env["RUNWIELD_CLAUDE_FIXTURE_PIPE_FAILURE"];
    const exitCodeText = process.env["RUNWIELD_CLAUDE_FIXTURE_EXIT_CODE"];
    if (pipeFailure === "close-before-input") {
        await appendLogLine({ pid: process.pid, stdoutCloseBeforeInput: true });
        closeSync(1);
        await sleep(15_000);
        await appendLogLine({ naturalTimeout: true });
        return;
    }
    if (exitCodeText && pipeFailure === "before-input") {
        const capturedStream = process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"];
        if (capturedStream) {
            writeSync(1, await fsReadFile(capturedStream));
            process.exit(Number.parseInt(exitCodeText, 10));
        }
        exitWithDiagnostics(exitCodeText);
    }
    const streamed = process.argv.includes("--input-format");
    const lines = streamed ? createInterface({ input: process.stdin })[Symbol.asyncIterator]() : null;
    const initialLine = lines ? (await lines.next()).value || "" : "";
    const initial = initialLine ? (JSON.parse(initialLine) as JsonObject) : null;
    const initialMessage = initial?.message as JsonObject | undefined;
    const stdin = streamed ? String(initialMessage?.content || "") : await readStreamText(process.stdin);
    if (pipeFailure === "linger-after-result" && lines) {
        await appendLogLine({ pid: process.pid, args: process.argv.slice(2), stdin });
        const text = "The response completed.";
        writeSync(1, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n");
        writeSync(1, JSON.stringify({ type: "result", result: text }) + "\n");
        if (!(await lines.next()).done) throw new Error("Expected stdin to close after the final result");
        closeSync(1);
        await appendLogLine({ stdoutClosedAfterStdin: true });
        await sleep(15_000);
        await appendLogLine({ naturalTimeout: true });
        return;
    }
    if ((pipeFailure === "result-then-stdout-eof" || pipeFailure === "result-with-late-ack") && lines) {
        await appendLogLine({ pid: process.pid, waitingForSteering: true, stdin });
        const steering = (await lines.next()).value;
        if (!steering) throw new Error("Expected a live steering request");
        const pending = JSON.parse(steering) as JsonObject;
        await appendLogLine({ unacknowledgedSteering: pending });
        const text = "The first turn settled.";
        writeSync(1, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n");
        const result = JSON.stringify({ type: "result", result: text }) + "\n";
        writeSync(1, result);
        if (pipeFailure === "result-with-late-ack") {
            const collectInput = lines.next();
            const closedBeforeAck = await Promise.race([collectInput.then(() => true), sleep(100).then(() => false)]);
            if (closedBeforeAck) throw new Error("Initial result closed stdin before the late acknowledgment");
            writeSync(1, JSON.stringify({ ...pending, isReplay: true }) + "\n");
            writeSync(1, result);
            const inputEnd = await collectInput;
            if (!inputEnd.done) throw new Error("Expected stdin EOF after the late acknowledgment");
            await appendLogLine({ lateAcknowledgment: true });
            return;
        }
        closeSync(1);
        const deadline = setTimeout(() => {
            appendLogLine({ naturalTimeout: true }).finally(() => process.exit(2));
        }, 15_000);
        try {
            for await (const line of { [Symbol.asyncIterator]: () => lines }) {
                await appendLogLine({ unexpectedInputAfterResult: line });
            }
        } finally {
            clearTimeout(deadline);
        }
        await appendLogLine({ stdinEndedAfterResult: true });
        process.exit(Number.parseInt(exitCodeText || "0", 10));
    }
    let replayEnabled = false;
    const pendingReplays: JsonObject[] = [];
    let completedText: string | null = null;
    const replay = async (message: JsonObject) => {
        await appendLogLine({ consumed: message });
        console.log(JSON.stringify({ ...message, isReplay: true }));
        if (completedText !== null) {
            console.log(
                JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: completedText }] } }),
            );
            console.log(
                JSON.stringify({ type: "result", result: completedText, usage: { input_tokens: 1, output_tokens: 2 } }),
            );
        }
    };
    const inputDone = lines
        ? (async () => {
              for await (const line of { [Symbol.asyncIterator]: () => lines }) {
                  const message = JSON.parse(line) as JsonObject;
                  if (message.type === "control_request") {
                      const request = message.request as JsonObject;
                      const index = pendingReplays.findIndex((pending) => pending.uuid === request.message_uuid);
                      if (index >= 0) pendingReplays.splice(index, 1);
                      console.log(
                          JSON.stringify({
                              type: "control_response",
                              response: {
                                  subtype: "success",
                                  request_id: message.request_id,
                                  response: { cancelled: index >= 0 },
                              },
                          }),
                      );
                      continue;
                  }
                  await appendLogLine({ steering: message });
                  if (replayEnabled) await replay(message);
                  else pendingReplays.push(message);
              }
          })()
        : Promise.resolve();
    const promptIndex = process.argv.slice(2).indexOf("--append-system-prompt-file");
    const promptPath = promptIndex >= 0 ? process.argv.slice(2)[promptIndex + 1] : "";
    const promptText = await readTextFile(promptPath);
    await appendLogLine({ pid: process.pid, args: process.argv.slice(2), stdin, promptText });

    if (exitCodeText) {
        if (pipeFailure === "close-stdout") {
            closeSync(1);
            await sleep(50);
        }
        exitWithDiagnostics(exitCodeText);
    }

    const mcpConfigIndex = process.argv.slice(2).indexOf("--mcp-config");
    if (mcpConfigIndex >= 0) {
        const beforeMcpSleepMsText = process.env["RUNWIELD_CLAUDE_FIXTURE_BEFORE_MCP_SLEEP_MS"];
        if (beforeMcpSleepMsText) await sleep(Number.parseInt(beforeMcpSleepMsText, 10));
        await runMcpCalls(process.argv.slice(2)[mcpConfigIndex + 1]);
    }

    const sleepMsText = process.env["RUNWIELD_CLAUDE_FIXTURE_SLEEP_MS"];
    if (sleepMsText) {
        await appendLogLine({ sleepStarted: true });
        await sleep(Number.parseInt(sleepMsText, 10));
        await appendLogLine({ naturalTimeout: true });
    }
    replayEnabled = true;
    for (const message of pendingReplays.splice(0)) await replay(message);
    const malformed = process.env["RUNWIELD_CLAUDE_FIXTURE_MALFORMED"];
    if (malformed) {
        const lingerMs = Number(malformed);
        if (pipeFailure === "close-stdout") closeSync(1);
        else console.log("{malformed-stream-line");
        if (lingerMs > 1) {
            await sleep(lingerMs);
            await appendLogLine({ naturalTimeout: true });
        }
        return;
    }

    const descendantMarker = process.env["RUNWIELD_CLAUDE_FIXTURE_DESCENDANT_MARKER"];
    if (descendantMarker) await startLingeringDescendant(descendantMarker);
    const capturedStream = process.env["RUNWIELD_CLAUDE_FIXTURE_STREAM_FILE"];
    if (capturedStream) {
        const stream = await fsReadFile(capturedStream);
        const exitCode = process.env["RUNWIELD_CLAUDE_FIXTURE_CAPTURED_STREAM_EXIT_CODE"];
        if (exitCode) {
            writeSync(1, stream);
            const stderr = process.env["RUNWIELD_CLAUDE_FIXTURE_STDERR"];
            if (stderr) writeSync(2, stderr);
            process.exit(Number.parseInt(exitCode, 10));
        }
        await process.stdout.write(stream);
        return;
    }
    const output = process.env["RUNWIELD_CLAUDE_FIXTURE_OUTPUT"] || "";
    const parsedOutput = output ? (JSON.parse(output) as FixtureOutput) : null;
    const text = parsedOutput
        ? parsedOutput.result || "fixture"
        : process.env["RUNWIELD_CLAUDE_FIXTURE_TEXT"] || "fixture reply";
    if (process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_STREAM"]) {
        const half = Math.max(1, Math.ceil(text.length / 2));
        for (const thinking of ["thinking about it", "..."]) {
            console.log(
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking } },
                }),
            );
        }
        const textChunks = process.env["RUNWIELD_CLAUDE_FIXTURE_PARTIAL_CHARS"]
            ? Array.from(text)
            : [text.slice(0, half), text.slice(half)];
        for (const chunk of textChunks) {
            if (!chunk) continue;
            console.log(
                JSON.stringify({
                    type: "stream_event",
                    event: { type: "content_block_delta", delta: { type: "text_delta", text: chunk } },
                }),
            );
        }
    }
    console.log(
        JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text }] },
        }),
    );
    const postTerminalText = process.env["RUNWIELD_CLAUDE_FIXTURE_POST_TERMINAL_TEXT"] || "";
    if (postTerminalText) {
        console.log(
            JSON.stringify({
                type: "assistant",
                message: { content: [{ type: "text", text: postTerminalText }] },
            }),
        );
    }
    if (process.env["RUNWIELD_CLAUDE_FIXTURE_NO_RESULT"]) return;
    completedText = text;
    console.log(
        JSON.stringify({
            type: "result",
            result: text,
            ...(parsedOutput?.isError ? { is_error: true } : {}),
            session_id: "external-1",
            usage: { input_tokens: 1, output_tokens: 2 },
        }),
    );
    await inputDone;
}

await main();
