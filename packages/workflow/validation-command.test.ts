import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    mkdtemp as fsMkdtemp,
    rm as fsRm,
    writeFile as fsWriteFile,
    stat as fsStat,
    readFile as fsReadFile,
} from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { workflowValidationCommand } from "./validation-command.ts";

test("Session-free validation returns command_missing without prompting or starting a command", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-validation-command-"));
    try {
        let starts = 0;
        for (const settingsPolicy of ["ordinary-project", "exact-project"] as const) {
            const result = await workflowValidationCommand.run({
                cwd,
                settingsPolicy,
                onCommandStart: () => {
                    starts++;
                },
            });
            assertEquals(result, { kind: "command_missing" });
        }
        assertEquals(starts, 0);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Session-free validation saves an answer and runs it with ordinary or exact settings", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-validation-command-"));
    try {
        await workflowValidationCommand.save(cwd, "  printf ci-failed; exit 7  ", "exact-project");
        assertEquals(await workflowValidationCommand.resolve(cwd), "printf ci-failed; exit 7");
        assertEquals(getExactProjectCustomSetting("verification_command", cwd), "printf ci-failed; exit 7");
        for (const settingsPolicy of ["ordinary-project", "exact-project"] as const) {
            const commands: string[] = [];
            const result = await workflowValidationCommand.run({
                cwd,
                settingsPolicy,
                onCommandStart: (command) => {
                    commands.push(command);
                },
            });
            assertEquals(commands, ["printf ci-failed; exit 7"]);
            assertEquals(result.kind, "completed");
            if (result.kind !== "completed") throw new Error("Validation must complete.");
            assertEquals(result.exitCode, 7);
            assertStringIncludes(result.output, "ci-failed");
        }
        await fsWriteFile(
            join(cwd, ".wld", "settings.json"),
            JSON.stringify({ verification_command: "printf reloaded" }),
        );
        const result = await workflowValidationCommand.run({ cwd, settingsPolicy: "exact-project" });
        assertEquals(result.kind, "completed");
        if (result.kind !== "completed") throw new Error("Validation must complete.");
        assertEquals(result.exitCode, 0);
        assertStringIncludes(result.output, "reloaded");
        const settingsEngine = require.resolve("../pi-ai/settings-manager.ts");
        assertEquals(require.cache[settingsEngine], undefined);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Session-free validation does not start a command with an aborted signal", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-validation-command-"));
    try {
        await workflowValidationCommand.save(cwd, "touch should-not-run");
        const controller = new AbortController();
        controller.abort();
        let starts = 0;
        const result = await workflowValidationCommand.run({
            cwd,
            signal: controller.signal,
            onCommandStart: () => {
                starts++;
            },
        });
        assertEquals(result, { kind: "canceled", output: "Validation canceled." });
        assertEquals(starts, 0);
        assertEquals(await fsStat(join(cwd, "should-not-run")).catch(() => null), null);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("CI awaits candidate capture and honors cancellation during capture", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-validation-candidate-"));
    try {
        await workflowValidationCommand.save(cwd, "test -f candidate-captured; exit $?");
        const captured = await workflowValidationCommand.run({
            cwd,
            onCommandStart: async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                await fsWriteFile(join(cwd, "candidate-captured"), "captured");
            },
        });
        assertEquals(captured.kind, "completed");
        if (captured.kind !== "completed") throw new Error("Validation must complete.");
        assertEquals(captured.exitCode, 0);
        await workflowValidationCommand.save(cwd, "touch should-not-run");
        const controller = new AbortController();
        const canceled = await workflowValidationCommand.run({
            cwd,
            signal: controller.signal,
            onCommandStart: async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                controller.abort();
            },
        });
        assertEquals(canceled.kind, "canceled");
        assertEquals(await fsStat(join(cwd, "should-not-run")).catch(() => null), null);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

const commandRepository = defineGitFixture(async (root) => {
    await fsWriteFile(join(root, ".gitignore"), ".wld/\n");
    await fsWriteFile(join(root, "selected.test.ts"), 'test("selected", () => true);\n');
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Base"]);
});

test("CORE-VAL-15: affected tests fall back to the full command", async (t) => {
    const cwd = await commandRepository.checkout();
    t.after(() => fsRm(cwd, { recursive: true }));
    const base = await git(cwd, ["rev-parse", "HEAD^{tree}"]);
    await workflowValidationCommand.save(cwd, "printf full-command");
    for (const [template, affectedSince, fallbackReason] of [
        [undefined, base, "The affected_tests_command setting is missing or invalid."],
        ["printf 'affected %s' {tests}", base, "No affected tests were found."],
        ["printf 'affected %s' {tests}", "invalid-tree", "Affected tests could not be selected."],
    ] as const) {
        if (template) setExactProjectCustomSetting("affected_tests_command", template, cwd);
        const starts: string[] = [];
        const result = await workflowValidationCommand.run({
            cwd,
            affectedSince,
            onCommandStart(command, check) {
                starts.push(command);
                assertEquals(check, { coverage: "full", fallbackReason });
            },
        });
        assertEquals(starts, ["printf full-command"]);
        if (result.kind !== "completed") throw new Error("Expected the full command to run.");
        assertEquals(result.check, { coverage: "full", fallbackReason });
        assertStringIncludes(result.output, "full-command");
        assertStringIncludes(await fsReadFile(result.logPath!, "utf8"), "$ printf full-command\n");
    }
});

test("CORE-VAL-17: full mode ignores affected tests", async (t) => {
    const cwd = await commandRepository.checkout();
    t.after(() => fsRm(cwd, { recursive: true }));
    const affectedSince = await git(cwd, ["rev-parse", "HEAD^{tree}"]);
    await fsWriteFile(join(cwd, "selected.test.ts"), 'test("edited", () => true);\n');
    setExactProjectCustomSetting("affected_tests_command", "printf 'affected %s' {tests}", cwd);
    assertEquals((await workflowValidationCommand.run({ cwd, affectedSince })).kind, "command_missing");
    await workflowValidationCommand.save(cwd, "printf full-command");
    const automatic = await workflowValidationCommand.run({ cwd, affectedSince });
    if (automatic.kind !== "completed") throw new Error("Expected an affected command.");
    assertEquals(automatic.check, { coverage: "affected", tests: 1 });
    setExactProjectCustomSetting("mechanicalValidation", "full", cwd);
    const result = await workflowValidationCommand.run({ cwd, affectedSince });
    if (result.kind !== "completed") throw new Error("Expected the full command to run.");
    assertEquals(result.check, { coverage: "full" });
    assertStringIncludes(result.output, "full-command");
});
