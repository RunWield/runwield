import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { realpath } from "node:fs/promises";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { test } from "node:test";
import { runLoadPlanCommand } from "../load-plan/index.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";

const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const fixture = defineCommittedGitFixture();

test("direct chat startup checks the primary checkout before runtime writers", async () => {
    const home = await realpath(await fixture.checkout());
    const trees = mkdtempSync(join(tmpdir(), "directory-warning-"));
    const tree = join(trees, "linked");
    try {
        await git(home, ["worktree", "add", "-b", "direct-chat-folder-warning", tree]);
        const script = join(trees, "startup.ts");
        writeText(
            script,
            `import { startInteractiveSession } from ${JSON.stringify(
                moduleUrl("../../../tui/chat-session.ts"),
            )};\nawait startInteractiveSession(null, {});`,
        );
        writeText(join(home, ".gitignore"), "# unchanged\n");
        const before = readText(join(home, ".gitignore"));
        const output = await collectOutput(
            Bun.spawn({
                cmd: [process.execPath, "--no-env-file", "--no-install", script],
                cwd: tree,
                env: { ...process.env, HOME: home, WLD_TEST_SANDBOX_HOME: home },
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
            }),
        );
        assertEquals(output.code, 1);
        assertStringIncludes(decode(output.stderr), "--allow-system-directory");
        assertEquals(readText(join(home, ".gitignore")), before);
        assertEquals(
            [...readdirSync(home, { withFileTypes: true })].some((entry) => entry.name === ".wld"),
            false,
        );
    } finally {
        rmSync(trees, { recursive: true });
        rmSync(home, { recursive: true });
    }
});

test("real stdin closure cancels the directory selector and restores terminal resources", async () => {
    const home = mkdtempSync(join(tmpdir(), "directory-warning-"));
    const scripts = mkdtempSync(join(tmpdir(), "directory-warning-"));
    try {
        const script = join(scripts, "closure.ts");
        writeText(
            script,
            `
import process from "node:process";
import { confirmProjectDirectory } from ${JSON.stringify(moduleUrl("../../../tui/directory-warning.ts"))};
import { initTUIWithPair, RunWieldTui, stopTUI } from ${JSON.stringify(moduleUrl("../../../tui/tui.ts"))};
import { VirtualTerminal } from ${JSON.stringify(moduleUrl("../../../tui/testing/virtual-terminal.ts"))};
const terminal = new VirtualTerminal();
const tui = new RunWieldTui(terminal);
initTUIWithPair({ terminal, tui });
process.stdin.resume();
const ended = process.stdin.listenerCount("end");
const closed = process.stdin.listenerCount("close");
console.log("READY");
const continued = await confirmProjectDirectory();
if (continued) throw new Error("EOF continued startup");
if (process.stdin.listenerCount("end") !== ended || process.stdin.listenerCount("close") !== closed) throw new Error("Input listeners leaked");
stopTUI();
if (!terminal.stopped) throw new Error("Terminal was not restored");
console.log("CANCELED");
`,
        );
        const child = Bun.spawn({
            cmd: [process.execPath, "--no-env-file", "--no-install", script],
            cwd: home,
            env: { ...process.env, HOME: home, WLD_TEST_SANDBOX_HOME: home },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
        });
        const [readyStream, outputStream] = child.stdout.tee();
        const reader = readyStream.getReader();
        const first = await reader.read();
        assertStringIncludes(decode(first.value!), "READY");
        void reader.cancel();
        reader.releaseLock();
        child.stdin.end();
        const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
        try {
            const output = await collectOutput(child, outputStream);
            assertEquals(output.code, 0, decode(output.stderr));
            assertStringIncludes(decode(output.stdout), "CANCELED");
        } finally {
            clearTimeout(timeout);
        }
    } finally {
        rmSync(home, { recursive: true });
        rmSync(scripts, { recursive: true });
    }
});

test("ACP can archive a saved draft without a terminal directory prompt", async () => {
    await withRuntimeCommandFixture("acp-selected-directory-", async ({ homeDir }) => {
        const projectRoot = homeDir;
        const runtime = createSessionRuntime();
        const messages: string[] = [];
        try {
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.write({ name: "acp", body: "# ACP test document" });
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            await runLoadPlanCommand(["acp"], {
                slashSurface: "acp",
                sessionRuntime: runtime,
                sessionId,
                uiAPI: {
                    abortActivePrompt: () => {},
                    appendSystemMessage: (message) => messages.push(message),
                    appendAgentMessageStart: () => ({ appendText: () => {} }),
                    requestRender: () => {},
                    promptSelect: (title, options) => {
                        const choice = title === "Work on acp" ? "stop_or_finish" : "archive";
                        if (choice === "archive") assertEquals(title, "Stop or finish acp");
                        assertEquals(
                            options.some(({ value }) => value === choice),
                            true,
                        );
                        return Promise.resolve(choice);
                    },
                    promptText: () => Promise.resolve(null),
                    showModelSelector: () => {},
                },
            });
            assertStringIncludes(messages.join("\n"), "Archived acp.");
            const archived = await plans.get(plan.id);
            assertEquals(archived.archived, true);
            assertEquals(archived.body, plan.body);
            assertEquals(messages.join("\n").includes("System or home folder"), false);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("explicit acknowledgement covers only its inspected root and canonical aliases", async () => {
    const home = mkdtempSync(join(tmpdir(), "directory-warning-"));
    const scripts = mkdtempSync(join(tmpdir(), "directory-warning-"));
    try {
        const alias = join(scripts, "home-alias");
        symlinkSync(home, alias);
        const script = join(scripts, "bound-consent.ts");
        writeText(
            script,
            `
import { confirmProjectDirectory } from ${JSON.stringify(moduleUrl("../../../tui/directory-warning.ts"))};
if (!await confirmProjectDirectory(${JSON.stringify(home)}, true)) throw new Error("Acknowledgement failed");
if (!await confirmProjectDirectory(${JSON.stringify(alias)})) throw new Error("Alias asked twice");
try {
    await confirmProjectDirectory(${JSON.stringify(process.platform === "win32" ? "C:\\" : "/")});
    throw new Error("Different root was authorized");
} catch (error) {
    if (!error.message.includes("--allow-system-directory")) throw error;
}
`,
        );
        const output = await collectOutput(
            Bun.spawn({
                cmd: [process.execPath, "--no-env-file", "--no-install", script],
                cwd: home,
                env: { ...process.env, HOME: home, WLD_TEST_SANDBOX_HOME: home },
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
            }),
        );
        assertEquals(output.code, 0, decode(output.stderr));
    } finally {
        rmSync(scripts, { recursive: true });
        rmSync(home, { recursive: true });
    }
});

async function collectOutput(
    child: Bun.Subprocess<"pipe" | "ignore" | "inherit", "pipe", "pipe">,
    outputStream = child.stdout,
) {
    const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(outputStream).bytes(),
        new Response(child.stderr).bytes(),
    ]);
    return { code, stdout, stderr };
}

function readText(path: string): string {
    return readFileSync(path, "utf8");
}
function writeText(path: string, text: string): void {
    writeFileSync(path, text);
}
