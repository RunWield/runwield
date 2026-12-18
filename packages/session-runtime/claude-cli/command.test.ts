import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import process from "node:process";
import { test } from "node:test";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import { prepareClaudeCliCommand, removeClaudeCliFiles } from "./command.ts";

test("prepareClaudeCliCommand sets MCP tool idle timeout environment", async () => {
    await withProcessGlobalTestLock(async () => {
        const prior = process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"];
        delete process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"];
        const command = await prepareClaudeCliCommand({ selector: "sonnet", systemPrompt: "system" });
        try {
            assertEquals(command.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, String(24 * 60 * 60 * 1000));
        } finally {
            await removeClaudeCliFiles(command);
            if (prior === undefined) delete process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"];
            else process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"] = prior;
        }
    });
});

test("prepareClaudeCliCommand preserves a longer inherited MCP tool idle timeout", async () => {
    await withProcessGlobalTestLock(async () => {
        const prior = process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"];
        process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"] = "90000000";
        const command = await prepareClaudeCliCommand({ selector: "sonnet", systemPrompt: "system" });
        try {
            assertEquals(command.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, "90000000");
        } finally {
            await removeClaudeCliFiles(command);
            if (prior === undefined) delete process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"];
            else process.env["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"] = prior;
        }
    });
});

test("Claude CLI command uses direct argv with stream-json and no resume", async () => {
    const command = await prepareClaudeCliCommand({ selector: "sonnet", systemPrompt: "system" });
    try {
        assertEquals(command.command, "claude");
        assertEquals(command.args.slice(0, command.args.indexOf("--allowedTools")), [
            "-p",
            "--model",
            "sonnet",
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--replay-user-messages",
            "--verbose",
            "--include-partial-messages",
            "--no-session-persistence",
            "--permission-mode",
            "acceptEdits",
            "--append-system-prompt-file",
            command.promptFilePath,
        ]);
        assertEquals(command.args.includes("--resume"), false);
    } finally {
        await removeClaudeCliFiles(command);
    }
});

test("Claude CLI command pre-authorizes project and workflow tools", async () => {
    const command = await prepareClaudeCliCommand({
        selector: "sonnet",
        systemPrompt: "system",
        allowedToolNames: [
            "runwield_triage_report",
            "runwield_triage_report",
            "mcp__runwield__runwield_triage_report",
            "mcp__runwield__web_search",
            "mcp__runwield__web_fetch",
            "mcp__runwield__web_code_search",
            "mcp__runwield__web_docs_search",
        ],
    });
    try {
        const allowedIndex = command.args.indexOf("--allowedTools");
        assertEquals(allowedIndex >= 0, true);
        const allowedTools = command.args.slice(allowedIndex + 1);
        assertEquals(allowedTools.includes("Read"), true);
        assertEquals(allowedTools.includes("Write"), true);
        assertEquals(allowedTools.includes("Edit"), true);
        assertEquals(allowedTools.includes("MultiEdit"), true);
        assertEquals(allowedTools.includes("Bash"), true);
        assertEquals(allowedTools.includes("WebFetch"), false);
        assertEquals(allowedTools.includes("WebSearch"), false);
        assertEquals(allowedTools.includes("mcp__runwield__web_search"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_fetch"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_code_search"), true);
        assertEquals(allowedTools.includes("mcp__runwield__web_docs_search"), true);
        assertEquals(allowedTools.includes("EnterWorktree"), true);
        assertEquals(allowedTools.filter((tool) => tool === "runwield_triage_report").length, 1);
        assertEquals(allowedTools.includes("mcp__runwield__runwield_triage_report"), true);
    } finally {
        await removeClaudeCliFiles(command);
    }
});

test("Claude planning checkout mutations must use the RunWield bridge", async () => {
    const bridged = ["mcp__runwield__write", "mcp__runwield__edit", "mcp__runwield__bash"];
    const command = await prepareClaudeCliCommand({
        selector: "sonnet",
        systemPrompt: "system",
        guardedPlanning: true,
        allowedToolNames: bridged,
    });
    try {
        const toolsIndex = command.args.indexOf("--tools");
        assertEquals(toolsIndex >= 0, true);
        const native = command.args[toolsIndex + 1].split(",");
        assertEquals(native.includes("Read"), true);
        for (const name of ["Write", "Edit", "Bash", "Agent"]) assertEquals(native.includes(name), false);
        const allowed = command.args.slice(command.args.indexOf("--allowedTools") + 1);
        for (const name of bridged) assertEquals(allowed.includes(name), true);
    } finally {
        await removeClaudeCliFiles(command);
    }
});

test("Claude CLI command writes an owner-only appended prompt file", async () => {
    const command = await prepareClaudeCliCommand({ selector: "opus", systemPrompt: "private prompt" });
    try {
        assertEquals(await fsReadFile(command.promptFilePath, "utf8"), "private prompt");
        const mode = (await fsStat(command.promptFilePath)).mode;
        if (process.platform !== "win32" && mode !== null) assertEquals(mode & 0o777, 0o600);
    } finally {
        await removeClaudeCliFiles(command);
    }
});
