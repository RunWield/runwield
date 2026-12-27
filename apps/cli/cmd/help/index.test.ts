import { type CapturedProcessOutput, captureForegroundProcess } from "@runwield/resources/process";
import { bunEvalArgs } from "../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { printCommandHelp, printGlobalHelp, runHelpCommand } from "./index.ts";

const decoder = new TextDecoder();

async function runHelpChild(argv: string[]): Promise<CapturedProcessOutput> {
    const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-help-command-"));
    const homeDir = join(fixtureRoot, "home");
    const projectRoot = join(fixtureRoot, "project");
    await Promise.all([fsMkdir(homeDir, { recursive: true }), fsMkdir(projectRoot, { recursive: true })]);
    const moduleUrl = import.meta.resolve("./index.ts");
    const source =
        `import { runHelpCommand } from ${JSON.stringify(moduleUrl)};\n` +
        `await runHelpCommand(${JSON.stringify(argv)});\n`;
    try {
        return await captureForegroundProcess(process.execPath, {
            args: bunEvalArgs(source),
            cwd: projectRoot,
            env: {
                HOME: homeDir,
                WLD_TEST_SANDBOX_HOME: homeDir,
            },
        });
    } finally {
        await fsRm(fixtureRoot, { recursive: true }).catch(() => {});
    }
}

function decodeCommandStderr(output: Uint8Array): string {
    return decoder.decode(output);
}

async function captureLogs(run: () => void | Promise<void>): Promise<string[]> {
    const logs: string[] = [];
    const original = console.log;
    console.log = (message = "") => logs.push(String(message));
    try {
        await run();
    } finally {
        console.log = original;
    }
    return logs;
}

test("help formatters read the real command registry", async () => {
    assertEquals(printCommandHelp("does-not-exist"), false);

    const globalLogs = await captureLogs(() => printGlobalHelp());
    assertStringIncludes(globalLogs.join("\n"), "Usage:");
    assertStringIncludes(globalLogs.join("\n"), "router");

    const commandLogs = await captureLogs(() => runHelpCommand(["model"]));
    assertStringIncludes(commandLogs.join("\n"), "Usage (model):");
});

test("attached help lists supported operations without a submit alias", async () => {
    const logs = await captureLogs(() => {
        printCommandHelp("attached");
    });
    const help = logs.join("\n");

    for (const operation of ["activate", "triage_report", "status", "read_plan", "write_plan"]) {
        assertStringIncludes(help, `attached ${operation} < input.json`);
    }
    assertStringIncludes(help, "attached mcp");
    assertEquals(help.includes("attached submit"), false);
});

test("help command renders through the passed-in TUI surface", async () => {
    const messages: Array<{ message: string; isError: boolean }> = [];
    const uiAPI = {
        appendSystemMessage(message: string, isError = false): void {
            messages.push({ message, isError });
        },
    };

    await runHelpCommand(["model"], { uiAPI });
    await runHelpCommand(["does-not-exist"], { uiAPI });

    assertStringIncludes(messages[0].message, "Usage (model):");
    assertEquals(messages[0].isError, false);
    assertEquals(messages[1], {
        message: "[RunWield] Unknown command for help: does-not-exist",
        isError: true,
    });
});

test("unknown CLI help exits the isolated process with status one", async () => {
    const result = await runHelpChild(["does-not-exist"]);

    assertEquals(result.code, 1);
    assertStringIncludes(decodeCommandStderr(result.stderr), "Unknown command for help: does-not-exist");
    assertEquals(decoder.decode(result.stdout), "\n");
});

test("help flags use real argument parsing in an isolated project", async () => {
    const result = await runHelpChild(["--help"]);

    assertEquals(result.code, 0);
    assertStringIncludes(decoder.decode(result.stdout), "RunWield — Plan-by-Default Coding Harness");
    assertEquals(decodeCommandStderr(result.stderr), "");
});
