import { toolRegistry } from "@runwield/tools";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { assertEquals, assertRejects } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { parse as parseJsonc } from "@runwield/parsing/jsonc";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createSaveProjectCommandsTool } from "@runwield/session-runtime/host/native-tools/init-verification-command";
import { createInitVerificationCommandOperation } from "./verification-command.ts";

interface InitVerificationCommandParams {
    command?: string;
    setupCommand?: string;
    affectedTestsCommand?: string;
    verificationNotImplemented?: boolean;
}

interface InitVerificationCommandDetails {
    outcome: "saved" | "rejected";
    verificationCommand?: string;
    setupCommand?: string;
    affectedTestsCommand?: string;
    reason?: string;
}

const EXTENSION_CONTEXT = {} as ExtensionToolContext;

async function executeTool(
    operation: ReturnType<typeof createInitVerificationCommandOperation>,
    params: InitVerificationCommandParams,
) {
    return (await operation.tool.execute(
        "tool-call-1",
        params,
        undefined,
        undefined,
        EXTENSION_CONTEXT,
    )) as AgentToolResult<InitVerificationCommandDetails>;
}

async function readProjectSettings(projectRoot: string) {
    const text = await fsReadFile(join(projectRoot, ".wld", "settings.json"), "utf8");
    return parseJsonc(text) as {
        verification_command?: string;
        worktree_setup_command?: string;
        affected_tests_command?: string;
        codereview?: string;
        nested?: { retained?: boolean };
    };
}

test("init verification command operation saves the exact placeholder for no implemented verification", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "init-verification-placeholder-"));
    const operation = createInitVerificationCommandOperation({ projectRoot });

    const result = await executeTool(operation, { verificationNotImplemented: true });

    assertEquals(result.details, {
        outcome: "saved",
        verificationCommand: toolRegistry.get("init_save_verification_command").placeholder,
    });
    assertEquals(operation.getConfirmedCommand(), toolRegistry.get("init_save_verification_command").placeholder);
    assertEquals(
        (await readProjectSettings(projectRoot)).verification_command,
        toolRegistry.get("init_save_verification_command").placeholder,
    );
});

test("init verification command operation preserves unrelated project settings", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "init-verification-preserve-"));
    await fsMkdir(join(projectRoot, ".wld"));
    await fsWriteFile(
        join(projectRoot, ".wld", "settings.json"),
        '{\n  // keep review gate\n  "codereview": "ask",\n  "nested": { "retained": true }\n}\n',
    );
    const operation = createInitVerificationCommandOperation({ projectRoot });

    await executeTool(operation, { command: "npm run verify" });

    assertEquals(await readProjectSettings(projectRoot), {
        codereview: "ask",
        nested: { retained: true },
        verification_command: "npm run verify",
    });
});

test("init verification command operation rejects unresolved outcomes", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "init-verification-reject-"));
    const cases: InitVerificationCommandParams[] = [
        {},
        { command: "   " },
        { command: "bun run ci", verificationNotImplemented: true },
        { command: " ", setupCommand: "bun install" },
        { verificationNotImplemented: false, setupCommand: "" },
    ];

    for (const params of cases) {
        const operation = createInitVerificationCommandOperation({ projectRoot });
        const result = await executeTool(operation, params);

        assertEquals(result.details.outcome, "rejected");
        assertEquals(operation.getConfirmedCommand(), undefined);
    }

    await assertRejects(() => fsStat(join(projectRoot, ".wld", "settings.json")), Error, "ENOENT");
});

for (const setupCommand of ["bun run install:locked", ""]) {
    test(`the existing Init save tool accepts setup alone or both commands: ${setupCommand || "none"}`, async () => {
        const projectRoot = await fsMkdtemp(join(tmpdir(), "init-project-commands-"));
        const operation = createInitVerificationCommandOperation({ projectRoot });
        await executeTool(operation, { command: "bun run ci" });
        const setup = await executeTool(operation, { setupCommand });
        assertEquals(setup.details, { outcome: "saved", setupCommand });
        assertEquals(operation.getConfirmedSetupCommand(), setupCommand);
        assertEquals(await readProjectSettings(projectRoot), {
            verification_command: "bun run ci",
            worktree_setup_command: setupCommand,
        });
        await executeTool(operation, { command: "bun run verify" });
        assertEquals((await readProjectSettings(projectRoot)).worktree_setup_command, setupCommand);
        const both = await executeTool(operation, { command: "bun run ci", setupCommand });
        assertEquals(both.details, { outcome: "saved", verificationCommand: "bun run ci", setupCommand });
    });
}

test("planning saves the first confirmed verification command and cannot replace it or set up worktrees", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "planner-verification-command-"));
    const tool = createSaveProjectCommandsTool(root, { planning: true });
    const execute = (params: InitVerificationCommandParams) =>
        tool.execute("planner-command", params, undefined, undefined, EXTENSION_CONTEXT);
    assertEquals((await execute({ setupCommand: "bun install" })).details.outcome, "rejected");
    const result = await execute({ verificationNotImplemented: true });
    assertEquals(result.details.outcome, "saved");
    const confirmed = toolRegistry.get("init_save_verification_command").placeholder;
    assertEquals((await readProjectSettings(root)).verification_command, confirmed);
    assertEquals((await execute({ command: "bun run ci" })).details.outcome, "rejected");
    assertEquals(await readProjectSettings(root), { verification_command: confirmed });
});

test("Init saves an optional affected tests command and planning cannot set it", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "init-affected-command-"));
    const operation = createInitVerificationCommandOperation({ projectRoot });
    const affectedTestsCommand = "npm run lint && npx vitest run {tests}";
    assertEquals((await executeTool(operation, { affectedTestsCommand: "vitest run" })).details.outcome, "rejected");
    const planning = createSaveProjectCommandsTool(projectRoot, { planning: true });
    const forbidden = await planning.execute(
        "planning",
        { command: "npm run ci", affectedTestsCommand },
        undefined,
        undefined,
        EXTENSION_CONTEXT,
    );
    assertEquals(forbidden.details.outcome, "rejected");
    await assertRejects(() => fsStat(join(projectRoot, ".wld", "settings.json")), Error, "ENOENT");
    assertEquals((await executeTool(operation, { affectedTestsCommand })).details, {
        outcome: "saved",
        affectedTestsCommand,
    });
    await executeTool(operation, { command: "npm run ci" });
    assertEquals(await readProjectSettings(projectRoot), {
        verification_command: "npm run ci",
        affected_tests_command: affectedTestsCommand,
    });
});
